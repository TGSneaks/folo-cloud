import { db, bumpVersion } from "./db.js";
import { SOURCES, applyProfile, pollAccount } from "./ingest.js";

export const PLATFORMS = ["x", "instagram", "rss"];

export function cleanHandle(platform, raw) {
  let h = String(raw || "").trim();
  if (platform === "rss") return h;
  h = h.replace(/^https?:\/\/(?:www\.)?(?:x|twitter|instagram)\.com\//i, "").replace(/[/?#].*$/, "").replace(/^@/, "");
  return h;
}

export function listAccounts() {
  return db.prepare(`
    SELECT a.id, a.platform, a.handle, a.display_name, a.avatar_url, a.bio, a.followers, a.priority, a.muted,
           a.affinity, a.added_at, a.last_ok_at, a.last_error, a.fail_count, a.is_sample,
           (SELECT COUNT(*) FROM posts p WHERE p.account_id = a.id) AS post_count,
           (SELECT MAX(created_at) FROM posts p WHERE p.account_id = a.id) AS last_post_at
    FROM accounts a ORDER BY a.priority DESC, lower(COALESCE(a.display_name, a.handle))`).all();
}

/** Adds an account; validates it with the source unless `trust` is set (bulk imports). */
export async function addAccount(platform, rawHandle, { priority = 0, trust = false, sample = false } = {}) {
  if (!PLATFORMS.includes(platform)) throw new Error("Unknown platform");
  const handle = cleanHandle(platform, rawHandle);
  if (!handle) throw new Error("Enter a username");
  const src = SOURCES[platform];
  if (platform !== "rss" && src.HANDLE && !src.HANDLE.test(handle)) throw new Error("That doesn't look like a valid username");
  const existing = db.prepare("SELECT * FROM accounts WHERE platform=? AND handle_key=?").get(platform, handle.toLowerCase());
  if (existing) return { account: existing, existed: true };
  let profile = { handle };
  if (!trust) profile = await src.lookupProfile(handle);
  const now = Date.now();
  const info = db.prepare(`INSERT INTO accounts (platform, handle, handle_key, priority, added_at, updated_at, next_fetch_at, is_sample)
    VALUES (?,?,?,?,?,?,?,?)`).run(platform, profile.handle || handle, (profile.handle || handle).toLowerCase(), priority, now, now, now, sample ? 1 : 0);
  const id = Number(info.lastInsertRowid);
  applyProfile(id, profile);
  bumpVersion();
  const account = db.prepare("SELECT * FROM accounts WHERE id=?").get(id);
  if (!trust && !sample) pollAccount(account).catch(() => {}); // first posts arrive shortly
  return { account, existed: false, pending: !!profile.pending };
}

export function updateAccount(id, patch) {
  const a = db.prepare("SELECT * FROM accounts WHERE id=?").get(id);
  if (!a) throw new Error("Account not found");
  if (patch.priority !== undefined) db.prepare("UPDATE accounts SET priority=? WHERE id=?").run(Math.max(0, Math.min(2, Number(patch.priority) | 0)), id);
  if (patch.muted !== undefined) db.prepare("UPDATE accounts SET muted=? WHERE id=?").run(patch.muted ? 1 : 0, id);
  db.prepare("UPDATE accounts SET updated_at=? WHERE id=?").run(Date.now(), id);
  bumpVersion();
  return db.prepare("SELECT * FROM accounts WHERE id=?").get(id);
}

export function removeAccount(id) {
  db.prepare("DELETE FROM accounts WHERE id=?").run(id);
  bumpVersion();
}
