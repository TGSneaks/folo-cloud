// Learns from behaviour: likes, saves, shares, opening posts, reading time and "Not interested".
// Every device sends the same events, so learning and read history stay in sync.
import { db, json, getKV, setKV, bumpVersion } from "./db.js";
import { learnFilter } from "./filter.js";

const SIGNAL = { like: 1.0, bookmark: 1.3, share: 0.8, open: 0.35, video_play: 0.3, not_interested: -2.0,
  unlike: -0.6, unbookmark: -0.5 };

const insertEvent = db.prepare("INSERT OR IGNORE INTO events (client_id, post_id, account_id, type, value, ts, device) VALUES (?,?,?,?,?,?,?)");
const getPost = db.prepare("SELECT id, account_id, tokens, features, media FROM posts WHERE id = ?");
const upTok = db.prepare(`INSERT INTO token_affinity (token, w, n) VALUES (?, ?, 1)
  ON CONFLICT(token) DO UPDATE SET w = max(-2, min(2, w + excluded.w)), n = n + 1`);

function learn(post, signal, type, dwell) {
  if (!signal) return;
  db.prepare("UPDATE accounts SET affinity = max(-3, min(3, affinity + ?)) WHERE id = ?").run(0.08 * signal, post.account_id);
  const toks = json(post.tokens, []).slice(0, 14);
  for (const t of toks) upTok.run(t, (0.06 * signal) / Math.sqrt(toks.length || 1));
  const media = json(post.media, []);
  const kind = media.some((m) => m.type === "video") ? "video" : media.length ? "image" : "text";
  const pref = getKV("media_pref", {});
  pref[kind] = Math.max(-0.8, Math.min(0.8, (pref[kind] || 0) + 0.01 * signal));
  setKV("media_pref", pref);
  const features = json(post.features, null);
  if (features) {
    if (type === "not_interested") learnFilter(features, 1, 0.25);
    else if (type === "like" || type === "bookmark") learnFilter(features, 0, 0.08);
    else if (dwell) learnFilter(features, 0, 0.03);
  }
}

/** Applies a batch of client events. Each has a client-generated id so replays are harmless. */
export function recordEvents(events, device = "unknown") {
  let applied = 0, stateChanged = false;
  db.exec("BEGIN");
  try {
    for (const e of events.slice(0, 500)) {
      if (!e || typeof e.type !== "string") continue;
      const ts = Number(e.ts) || Date.now();
      const post = e.postId ? getPost.get(String(e.postId)) : null;
      const res = insertEvent.run(e.id ? String(e.id).slice(0, 64) : null, post?.id || null, post?.account_id || null, e.type, Number(e.value) || null, ts, device);
      if (e.id && res.changes === 0) continue; // already applied (offline queue replay)
      applied++;
      if (!post) continue;
      switch (e.type) {
        case "impression": {
          const dwell = Math.max(0, Math.min(120_000, Number(e.value) || 0));
          db.prepare(`INSERT INTO seen (post_id, first_ts, last_ts, dwell_ms) VALUES (?,?,?,?)
            ON CONFLICT(post_id) DO UPDATE SET last_ts = excluded.last_ts, dwell_ms = dwell_ms + excluded.dwell_ms`).run(post.id, ts, ts, dwell);
          if (dwell >= 3500) learn(post, Math.min(0.6, dwell / 20000), "dwell", true);
          else if (dwell > 0 && dwell < 700) learn(post, -0.04, "skip");
          break;
        }
        case "open": case "video_play":
          db.prepare(`INSERT INTO seen (post_id, first_ts, last_ts, opened) VALUES (?,?,?,1)
            ON CONFLICT(post_id) DO UPDATE SET opened = 1, last_ts = excluded.last_ts`).run(post.id, ts, ts);
          learn(post, SIGNAL[e.type], e.type); break;
        case "like": db.prepare("INSERT OR IGNORE INTO likes VALUES (?,?)").run(post.id, ts); learn(post, SIGNAL.like, "like"); stateChanged = true; break;
        case "unlike": db.prepare("DELETE FROM likes WHERE post_id=?").run(post.id); learn(post, SIGNAL.unlike, "unlike"); stateChanged = true; break;
        case "bookmark": db.prepare("INSERT OR IGNORE INTO bookmarks VALUES (?,?)").run(post.id, ts); learn(post, SIGNAL.bookmark, "bookmark"); stateChanged = true; break;
        case "unbookmark": db.prepare("DELETE FROM bookmarks WHERE post_id=?").run(post.id); learn(post, SIGNAL.unbookmark, "unbookmark"); stateChanged = true; break;
        case "share": learn(post, SIGNAL.share, "share"); break;
        case "not_interested":
          db.prepare("INSERT OR REPLACE INTO hidden VALUES (?,?,?)").run(post.id, ts, String(e.reason || "not_interested").slice(0, 40));
          learn(post, SIGNAL.not_interested, "not_interested"); stateChanged = true; break;
        case "undo_not_interested":
          db.prepare("DELETE FROM hidden WHERE post_id=?").run(post.id);
          learn(post, 1.5, "undo"); stateChanged = true; break;
      }
    }
    db.exec("COMMIT");
  } catch (err) { db.exec("ROLLBACK"); throw err; }
  if (stateChanged) bumpVersion();
  return { applied };
}

/** Gentle forgetting so tastes can change over time. */
export function decayAffinities() {
  db.exec("UPDATE token_affinity SET w = w * 0.97; DELETE FROM token_affinity WHERE abs(w) < 0.005 AND n < 3; UPDATE accounts SET affinity = affinity * 0.98;");
}
