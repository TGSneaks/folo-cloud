// Sync with the Folo iPhone app. The phone pulls what it needs to rank on its own while the PC is off
// (ranked posts with AI labels, follow list, learned model) and pushes the posts it collected itself,
// which are stored like any other post (same ids, so nothing is duplicated) and analysed by the PC's AI.
import { db, json, getKV, bumpVersion } from "./db.js";
import { getSettings } from "./settings.js";
import { rankFeed, present } from "./rank.js";
import { listAccounts } from "./accounts.js";
import { getModel } from "./filter.js";
import { analyzePost } from "./analyze.js";

/** A ranked post as the phone stores it: the feed item plus what it needs to re-rank and filter offline. */
export function syncItem(it) {
  return {
    ...present(it),
    filterScore: it.p.filter_score ?? 0, importance: it.p.importance ?? 0, clusterId: it.p.cluster_id || null,
    tokens: json(it.p.tokens, []), ai: json(it.p.llm, null)?.category || null,
  };
}

export function syncPull() {
  const s = getSettings();
  const now = Date.now();
  const items = rankFeed().slice(0, 500).map(syncItem);
  const ids = (sql) => db.prepare(sql).all().map((r) => r.post_id);
  return {
    now,
    settings: { weights: s.weights, filter: s.filter, recencyHalfLifeHours: s.recencyHalfLifeHours, breakingBoost: s.breakingBoost,
      seenPenalty: s.seenPenalty, authorDiversity: s.authorDiversity, maxAgeHours: s.maxAgeHours },
    model: getModel(),
    mediaPref: getKV("media_pref", {}) || {},
    tokens: Object.fromEntries(db.prepare("SELECT token, w FROM token_affinity WHERE abs(w) > 0.02 ORDER BY abs(w) DESC LIMIT 3000").all().map((r) => [r.token, r.w])),
    accounts: listAccounts().filter((a) => !a.is_sample),
    items,
    liked: ids("SELECT post_id FROM likes"),
    saved: ids("SELECT post_id FROM bookmarks"),
    hidden: ids(`SELECT post_id FROM hidden WHERE post_id IN (SELECT id FROM posts WHERE created_at > ${now - 5 * 86400_000})`),
  };
}

const insert = db.prepare(`
  INSERT INTO posts (id, account_id, platform, url, text, created_at, fetched_at, media, quote, likes, reposts, replies, views, author_followers)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(id) DO UPDATE SET
    likes = COALESCE(excluded.likes, likes), reposts = COALESCE(excluded.reposts, reposts),
    replies = COALESCE(excluded.replies, replies), views = COALESCE(excluded.views, views)`);

/** Stores posts the phone collected. Unknown accounts are ignored; known post ids only refresh counts. */
export async function syncPush(posts) {
  if (!Array.isArray(posts)) throw new Error("posts must be an array");
  const accountOf = db.prepare("SELECT id FROM accounts WHERE platform=? AND handle_key=?");
  const exists = db.prepare("SELECT 1 FROM posts WHERE id=?");
  const now = Date.now();
  const fresh = [];
  db.exec("BEGIN");
  try {
    for (const p of posts.slice(0, 1000)) {
      if (!p || !["x", "instagram"].includes(p.platform) || !p.nativeId || !Number.isFinite(p.createdAt)) continue;
      const acc = accountOf.get(p.platform, String(p.handle || "").toLowerCase());
      if (!acc) continue;
      const id = `${p.platform}:${p.nativeId}`;
      if (!exists.get(id)) fresh.push(id);
      insert.run(id, acc.id, p.platform, p.url || null, String(p.text || "").slice(0, 10000), Math.round(p.createdAt), now,
        JSON.stringify(Array.isArray(p.media) ? p.media.slice(0, 20) : []), p.quote ? JSON.stringify(p.quote) : null,
        p.likes ?? null, p.reposts ?? null, p.replies ?? null, p.views ?? null, p.authorFollowers ?? null);
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  for (const id of fresh) await analyzePost(id).catch(() => {});
  if (fresh.length) bumpVersion();
  return { received: posts.length, added: fresh.length };
}
