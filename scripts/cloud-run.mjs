// One cloud fetch, run by GitHub Actions every 15 minutes (see .github/workflows/fetch.yml). It keeps a small Folo
// database between runs, fetches the followed accounts, ranks the feed with the same code as the PC and
// writes it encrypted to site/feed.enc for the phone to read when the PC is off.
//
// Inputs (GitHub Actions secrets, never printed): FOLO_ACCOUNTS (JSON, sent by the PC's server/cloud.js) and
// FOLO_CLOUD_KEY (base64, 32 bytes). Logs only print counts: the repository is public, and so are its logs.
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

process.env.FOLO_NO_LISTEN = "1";
const say = console.log.bind(console);
console.log = console.info = console.warn = console.error = () => {};   // ingest logs name accounts

const key = Buffer.from(process.env.FOLO_CLOUD_KEY || "", "base64");
if (key.length !== 32) { say("FOLO_CLOUD_KEY missing or not 32 bytes"); process.exit(1); }
const wanted = JSON.parse(process.env.FOLO_ACCOUNTS || "[]");
if (!wanted.length) { say("FOLO_ACCOUNTS is empty"); process.exit(1); }

const { db } = await import("../server/db.js");
const { addAccount } = await import("../server/accounts.js");
const { pollAccount } = await import("../server/ingest.js");
const { rankFeed } = await import("../server/rank.js");
const { syncItem } = await import("../server/sync.js");

const BUDGET_MS = Number(process.env.FOLO_BUDGET_MS || 12 * 60_000);
const IG_PER_RUN = Number(process.env.FOLO_IG_PER_RUN || 8);
const started = Date.now();

// ---- follow list: mirror the PC's accounts, priorities and learned affinity
const keyOf = (a) => `${a.platform}:${a.handle.toLowerCase()}`;
const want = new Map(wanted.map((a) => [keyOf(a), a]));
for (const a of wanted) {
  try {
    const { account } = await addAccount(a.platform, a.handle, { trust: true });
    db.prepare("UPDATE accounts SET priority=?, affinity=?, muted=? WHERE id=?")
      .run(a.priority | 0, Number(a.affinity) || 0, a.muted ? 1 : 0, account.id);
  } catch { /* invalid handle: skip */ }
}
for (const a of db.prepare("SELECT id, platform, handle FROM accounts").all())
  if (!want.has(keyOf(a))) db.prepare("DELETE FROM accounts WHERE id=?").run(a.id);

// ---- fetch: every X account (a few at a time), then Instagram until it pushes back
const accounts = db.prepare("SELECT * FROM accounts WHERE muted=0").all();
const stats = { x: { ok: 0, failed: 0, added: 0 }, instagram: { ok: 0, failed: 0, added: 0, limited: false } };
const tally = (platform, r) => { const s = stats[platform]; r.ok ? s.ok++ : s.failed++; s.added += r.added || 0; };

const xs = accounts.filter((a) => a.platform === "x");
let next = 0;
await Promise.all(Array.from({ length: 4 }, async () => {
  while (next < xs.length && Date.now() - started < BUDGET_MS) tally("x", await pollAccount(xs[next++]));
}));

const igs = accounts.filter((a) => a.platform === "instagram")
  .sort((a, b) => (a.last_fetch_at || 0) - (b.last_fetch_at || 0)).slice(0, IG_PER_RUN);
for (const a of igs) {
  if (Date.now() - started > BUDGET_MS) break;
  const r = await pollAccount(a);
  tally("instagram", r);
  if (r.rateLimited) { stats.instagram.limited = true; break; }
}

// ---- rank with the PC's code, keep the top posts, drop anything older than 4 days from storage
const items = rankFeed().slice(0, 300).map(syncItem);
const unproxy = (u) => (typeof u === "string" && u.startsWith("/m?u=") ? decodeURIComponent(u.slice(5)) : u);
const fixMedia = (m) => ({ ...m, url: unproxy(m.url), preview: unproxy(m.preview) });
for (const it of items) {
  it.media = it.media.map(fixMedia);
  it.account.avatar = unproxy(it.account.avatar);
  it.alsoBy = it.alsoBy.map((a) => ({ ...a, avatar: unproxy(a.avatar) }));
  if (it.quote) it.quote = { ...it.quote, avatar: unproxy(it.quote.avatar), media: (it.quote.media || []).map(fixMedia) };
  delete it.why;
}
db.prepare("DELETE FROM posts WHERE created_at < ? AND id NOT IN (SELECT post_id FROM bookmarks)").run(Date.now() - 4 * 86400_000);

// The follow list goes along too, so a phone that has never reached the PC knows which accounts to check.
const followList = db.prepare("SELECT platform, handle, display_name, avatar_url, followers, priority, muted FROM accounts WHERE is_sample = 0").all()
  .map((a) => ({ ...a, avatar_url: unproxy(a.avatar_url) }));
const payload = Buffer.from(JSON.stringify({ generatedAt: Date.now(), stats, items, accounts: followList }));
const iv = randomBytes(12);
const c = createCipheriv("aes-256-gcm", key, iv);
const data = Buffer.concat([c.update(payload), c.final(), c.getAuthTag()]);  // WebCrypto expects the tag appended
const site = resolve(process.cwd(), "site");
mkdirSync(site, { recursive: true });
writeFileSync(resolve(site, "feed.enc"), JSON.stringify({ v: 1, iv: iv.toString("base64"), data: data.toString("base64") }));

db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
db.close();
say(`X ${stats.x.ok} ok, ${stats.x.failed} failed, ${stats.x.added} new | Instagram ${stats.instagram.ok} ok, ` +
  `${stats.instagram.failed} failed, ${stats.instagram.added} new${stats.instagram.limited ? ", rate-limited" : ""} | ` +
  `${items.length} posts in feed, ${Math.round((Date.now() - started) / 1000)}s`);
process.exit(0);
