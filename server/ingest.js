// Background ingestion: polls each followed account on its own staggered schedule with backoff,
// stores new posts, refreshes engagement counts, then runs content analysis.
import { db, json, bumpVersion } from "./db.js";
import { getSettings } from "./settings.js";
import { analyzePost, enrichWithAI } from "./analyze.js";
import { pruneMediaCache } from "./media.js";
import { gamingState, onGamingChange, startGamingWatch } from "./gaming.js";
import { unloadModels } from "./llm.js";
import * as X from "./sources/x.js";
import * as IG from "./sources/instagram.js";
import * as RSS from "./sources/rss.js";

export const SOURCES = { x: X, instagram: IG, rss: RSS };
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), "[ingest]", ...a);

const insertPost = db.prepare(`
  INSERT INTO posts (id, account_id, platform, url, text, created_at, fetched_at, media, quote, likes, reposts, replies, views, author_followers)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(id) DO UPDATE SET
    likes = COALESCE(excluded.likes, likes), reposts = COALESCE(excluded.reposts, reposts),
    replies = COALESCE(excluded.replies, replies), views = COALESCE(excluded.views, views),
    author_followers = COALESCE(excluded.author_followers, author_followers),
    media = CASE WHEN json_array_length(excluded.media) > json_array_length(media) THEN excluded.media ELSE media END,
    quote = COALESCE(excluded.quote, quote), text = CASE WHEN length(excluded.text) > length(text) THEN excluded.text ELSE text END,
    fetched_at = excluded.fetched_at`);

function intervalMinutes(platform, s) {
  return platform === "x" ? s.fetch.xIntervalMinutes : platform === "instagram" ? s.fetch.instagramIntervalMinutes : s.fetch.rssIntervalMinutes;
}

export function applyProfile(accountId, profile) {
  if (!profile) return;
  db.prepare(`UPDATE accounts SET display_name = COALESCE(?, display_name), avatar_url = COALESCE(?, avatar_url),
    followers = COALESCE(?, followers), bio = COALESCE(?, bio), updated_at = ? WHERE id = ?`)
    .run(profile.displayName || null, profile.avatarUrl || null, profile.followers ?? null, profile.bio || null, Date.now(), accountId);
}

export async function pollAccount(account) {
  const settings = getSettings();
  const source = SOURCES[account.platform];
  const now = Date.now();
  const known = new Set(db.prepare("SELECT substr(id, instr(id, ':') + 1) nid FROM posts WHERE account_id = ?").all(account.id).map((r) => r.nid));
  // Refresh counts on recent posts so engagement-relative-to-size reflects how a post is doing.
  const refresh = db.prepare(`SELECT substr(id, instr(id, ':') + 1) nid FROM posts WHERE account_id = ? AND created_at > ? AND fetched_at < ?
    ORDER BY created_at DESC LIMIT 3`).all(account.id, now - 24 * 3600_000, now - 2 * 3600_000).map((r) => r.nid);
  try {
    const { posts, profile, state } = await source.fetchAccount(account, { known, refresh, state: json(account.source_state, {}) });
    applyProfile(account.id, profile);
    const fresh = [];
    db.exec("BEGIN");
    try {
      for (const p of posts) {
        if (!p.nativeId || !Number.isFinite(p.createdAt)) continue;
        const id = `${account.platform}:${p.nativeId}`;
        if (!known.has(p.nativeId)) fresh.push(id);
        insertPost.run(id, account.id, account.platform, p.url || null, p.text || "", Math.round(p.createdAt), now,
          JSON.stringify(p.media || []), p.quote ? JSON.stringify(p.quote) : null,
          p.likes ?? null, p.reposts ?? null, p.replies ?? null, p.views ?? null, p.authorFollowers ?? null);
      }
      const next = now + intervalMinutes(account.platform, settings) * 60_000 * (0.85 + Math.random() * 0.3);
      db.prepare(`UPDATE accounts SET last_fetch_at=?, last_ok_at=?, last_error=NULL, fail_count=0, next_fetch_at=?, source_state=? WHERE id=?`)
        .run(now, now, Math.round(next), JSON.stringify(state || {}), account.id);
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
    for (const id of fresh) await analyzePost(id).catch((e) => log("analyze failed", id, e.message));
    if (fresh.length) { log(`${account.platform}/${account.handle}: ${fresh.length} new`); bumpVersion(); }
    return { ok: true, added: fresh.length };
  } catch (e) {
    const fails = account.fail_count + 1;
    const backoff = Math.min(6 * 3600_000, intervalMinutes(account.platform, settings) * 60_000 * 2 ** Math.min(fails - 1, 5));
    db.prepare("UPDATE accounts SET last_fetch_at=?, last_error=?, fail_count=?, next_fetch_at=? WHERE id=?")
      .run(now, String(e.message).slice(0, 400), fails, now + backoff, account.id);
    log(`${account.platform}/${account.handle} failed (${fails}): ${e.message}`);
    return { ok: false, error: e.message, rateLimited: !!e.rateLimited };
  }
}

let timer = null, busy = false, lastPrune = 0, aiBusy = false;
// Local-AI labelling runs beside fetching, never in front of it: a slow model must not delay new posts.
// While gaming it waits entirely; posts keep arriving and are labelled once the game closes.
function runAI() {
  if (aiBusy || gamingState().gaming) return;
  aiBusy = true;
  enrichWithAI(6).catch((e) => log("AI enrich failed", e.message)).finally(() => { aiBusy = false; });
}
async function tick() {
  if (busy) return;
  busy = true;
  try {
    const settings = getSettings();
    const due = db.prepare(`SELECT * FROM accounts WHERE is_sample = 0 AND platform != 'instagram' AND next_fetch_at <= ?
      ORDER BY priority DESC, next_fetch_at LIMIT 4`).all(Date.now());
    for (const a of due) {
      await pollAccount(a);
      await new Promise((r) => setTimeout(r, 1500 + Math.random() * 1500)); // be polite to free services
    }
    if (settings.ai.enabled) runAI();
    if (Date.now() - lastPrune > 6 * 3600_000) { lastPrune = Date.now(); pruneMediaCache(); pruneOld(); }
  } finally { busy = false; }
}

// Instagram has its own lane: logged-out reads are rate-limited per IP, so one profile at a time,
// at least 90 s apart, and a pause for everything Instagram when it says "please wait".
let igBusy = false, igLast = 0, igPausedUntil = 0, igPauseMs = 30 * 60_000;
async function igTick() {
  const mode = getSettings().instagram.mode;
  if (igBusy || mode === "off" || Date.now() < igPausedUntil || Date.now() - igLast < 90_000) return;
  const a = db.prepare(`SELECT * FROM accounts WHERE is_sample = 0 AND platform = 'instagram' AND next_fetch_at <= ?
    ORDER BY priority DESC, next_fetch_at LIMIT 1`).get(Date.now());
  if (!a) return;
  igBusy = true;
  try {
    const r = await pollAccount(a);
    igLast = Date.now();
    if (r.rateLimited) {
      igPausedUntil = Date.now() + igPauseMs;
      log(`instagram asked us to slow down; pausing Instagram for ${Math.round(igPauseMs / 60_000)} min`);
      igPauseMs = Math.min(4 * 3600_000, igPauseMs * 2);
    } else if (r.ok) igPauseMs = 30 * 60_000;
  } finally { igBusy = false; }
}
export const instagramStatus = () => ({ pausedUntil: igPausedUntil > Date.now() ? igPausedUntil : null });

/** Drops posts older than 30 days unless liked or saved, to keep the DB small and fast. */
function pruneOld() {
  db.prepare(`DELETE FROM posts WHERE created_at < ? AND id NOT IN (SELECT post_id FROM likes) AND id NOT IN (SELECT post_id FROM bookmarks)`)
    .run(Date.now() - 30 * 86400_000);
  db.prepare("DELETE FROM events WHERE ts < ?").run(Date.now() - 120 * 86400_000);
}

export function startIngest() {
  if (timer) return;
  // Spread first fetches so a restart doesn't hit every account at once.
  const rows = db.prepare("SELECT id FROM accounts WHERE next_fetch_at < ?").all(Date.now());
  rows.forEach((r, i) => db.prepare("UPDATE accounts SET next_fetch_at=? WHERE id=?").run(Date.now() + i * 4000, r.id));
  timer = setInterval(() => {
    tick().catch((e) => log("tick failed", e));
    igTick().catch((e) => log("instagram tick failed", e));
  }, 5000);
  startGamingWatch();
  onGamingChange((g) => {
    log(g.gaming ? `gaming detected (${g.reason}); AI paused, model unloaded` : "gaming ended; AI resumes");
    if (g.gaming) unloadModels();
  });
  log(`started; ${rows.length} accounts queued`);
}
export function stopIngest() { clearInterval(timer); timer = null; }
