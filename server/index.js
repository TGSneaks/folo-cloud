// Folo Personal: self-hosted backend. Serves the web app + JSON API, and runs ingestion.
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { getConnInfo } from "@hono/node-server/conninfo";
import { existsSync, readFileSync } from "node:fs";
import { resolve, relative } from "node:path";
import { APP_DIR, db, getKV, json } from "./db.js";
import { getSettings, updateSettings } from "./settings.js";
import { isSetUp, setPassword, verifyPassword, startSession, endSession, sessionOf, requireAuth, throttled, noteAttempt } from "./auth.js";
import { getSecrets, setSecrets, secretStatus } from "./secrets.js";
import { feedPage, rankFeed, present } from "./rank.js";
import { recordEvents, decayAffinities } from "./learn.js";
import { listAccounts, addAccount, updateAccount, removeAccount, cleanHandle, PLATFORMS } from "./accounts.js";
import { startIngest, pollAccount, SOURCES, instagramStatus } from "./ingest.js";
import { gamingState } from "./gaming.js";
import { startCloudSync } from "./cloud.js";
import { syncPull, syncPush } from "./sync.js";
import { mediaHandler } from "./media.js";
import { ollamaHealth } from "./llm.js";
import { seedSamples, removeSamples } from "./samples.js";
import { monitorAccounts, parseList, parseInstagramExport, parseOpml, importMany } from "./importers.js";

const app = new Hono();
const WEB_DIST = resolve(APP_DIR, "web", "dist");
const ip = (c) => c.req.header("x-forwarded-for")?.split(",")[0].trim() || getConnInfo(c).remote.address || "?";
const body = async (c) => { try { return await c.req.json(); } catch { return {}; } };

// Basic hardening headers for every response.
app.use("*", async (c, next) => {
  await next();
  c.header("x-content-type-options", "nosniff");
  c.header("referrer-policy", "no-referrer");
  c.header("x-frame-options", "DENY");
});

// ------------------------------------------------------------------ auth
app.get("/api/auth/status", (c) => c.json({ setup: isSetUp(), authed: !!sessionOf(c) }));

app.post("/api/auth/setup", async (c) => {
  if (isSetUp()) return c.json({ error: "Already set up" }, 409);
  const { password, device } = await body(c);
  try { setPassword(password); } catch (e) { return c.json({ error: e.message }, 400); }
  startSession(c, device);
  return c.json({ ok: true });
});

app.post("/api/auth/login", async (c) => {
  const addr = ip(c);
  if (throttled(addr)) return c.json({ error: "Too many attempts. Try again in 15 minutes." }, 429);
  const { password, device } = await body(c);
  noteAttempt(addr);
  if (!verifyPassword(String(password || ""), getSecrets().passwordHash)) return c.json({ error: "Wrong passphrase" }, 401);
  startSession(c, device);
  return c.json({ ok: true });
});

app.post("/api/auth/logout", (c) => { endSession(c); return c.json({ ok: true }); });

// Everything below needs a session (including the media proxy, so it can't be used as an open proxy).
app.use("/api/*", async (c, next) => (c.req.path.startsWith("/api/auth/") ? next() : requireAuth(c, next)));
app.use("/m", requireAuth);
app.get("/m", mediaHandler);

app.post("/api/auth/password", async (c) => {
  const { current, next } = await body(c);
  if (!verifyPassword(String(current || ""), getSecrets().passwordHash)) return c.json({ error: "Current passphrase is wrong" }, 401);
  try { setPassword(next); } catch (e) { return c.json({ error: e.message }, 400); }
  return c.json({ ok: true });
});

app.get("/api/devices", (c) => {
  const me = c.get("session").token_hash;
  return c.json(db.prepare("SELECT token_hash, device, created_at, last_seen, user_agent FROM sessions ORDER BY last_seen DESC").all()
    .map((s) => ({ id: s.token_hash.slice(0, 12), device: s.device, createdAt: s.created_at, lastSeen: s.last_seen, userAgent: s.user_agent, current: s.token_hash === me })));
});
app.delete("/api/devices/:id", (c) => {
  db.prepare("DELETE FROM sessions WHERE substr(token_hash, 1, 12) = ?").run(c.req.param("id"));
  return c.json({ ok: true });
});

// ------------------------------------------------------------------ state & settings (sync)
app.get("/api/state", async (c) => c.json({
  version: getKV("state_version", 0),
  settings: getSettings(),
  secrets: secretStatus(),
  ai: { ...(await ollamaHealth()), gaming: gamingState(),
    backlog: db.prepare("SELECT COUNT(*) n FROM posts WHERE llm IS NULL AND created_at > ?").get(Date.now() - 4 * 86400_000).n },
  instagram: instagramStatus(),
  counts: db.prepare(`SELECT (SELECT COUNT(*) FROM accounts) accounts, (SELECT COUNT(*) FROM posts) posts,
    (SELECT COUNT(*) FROM bookmarks) saved, (SELECT COUNT(*) FROM hidden) hidden`).get(),
}));
app.get("/api/version", (c) => c.json({ version: getKV("state_version", 0) }));
app.patch("/api/settings", async (c) => c.json(updateSettings(await body(c))));
app.post("/api/settings/reset-learning", (c) => {
  db.exec("DELETE FROM token_affinity; UPDATE accounts SET affinity = 0; DELETE FROM kv WHERE key IN ('filter_model','media_pref');");
  return c.json({ ok: true });
});

// ------------------------------------------------------------------ feed
app.get("/api/feed", (c) => c.json(feedPage(c.req.query("cursor"), Math.min(30, Number(c.req.query("limit")) || 12))));

app.get("/api/saved", (c) => {
  const ids = new Set(db.prepare("SELECT post_id FROM bookmarks").all().map((r) => r.post_id));
  const items = rankFeed({ includeAll: true }).filter((x) => ids.has(x.p.id));
  // Saved posts older than the feed window: load directly.
  const missing = [...ids].filter((id) => !items.some((x) => x.p.id === id));
  for (const id of missing) {
    const p = db.prepare(`SELECT p.*, a.handle, a.display_name, a.avatar_url, a.priority, 1 AS saved,
      (SELECT 1 FROM likes l WHERE l.post_id=p.id) AS liked FROM posts p JOIN accounts a ON a.id=p.account_id WHERE p.id=?`).get(id);
    if (p) items.push({ p, f: {}, score: 0 });
  }
  const order = new Map(db.prepare("SELECT post_id, ts FROM bookmarks").all().map((r) => [r.post_id, r.ts]));
  items.sort((a, b) => order.get(b.p.id) - order.get(a.p.id));
  return c.json({ items: items.map((x) => present(x)) });
});

app.post("/api/events", async (c) => {
  const { events } = await body(c);
  if (!Array.isArray(events)) return c.json({ error: "events must be an array" }, 400);
  return c.json(recordEvents(events, c.get("session").device));
});

// ------------------------------------------------------------------ iPhone app sync
app.get("/api/sync/pull", (c) => c.json(syncPull()));
app.post("/api/sync/posts", async (c) => {
  try { return c.json(await syncPush((await body(c)).posts)); } catch (e) { return c.json({ error: e.message }, 400); }
});

// ------------------------------------------------------------------ accounts
app.get("/api/accounts", (c) => c.json(listAccounts()));

app.get("/api/lookup", async (c) => {
  const platform = c.req.query("platform");
  if (!PLATFORMS.includes(platform)) return c.json({ error: "Unknown platform" }, 400);
  try { return c.json(await SOURCES[platform].lookupProfile(cleanHandle(platform, c.req.query("q")))); }
  catch (e) { return c.json({ error: e.message }, 404); }
});

app.post("/api/accounts", async (c) => {
  const { platform, handle, priority } = await body(c);
  try { return c.json(await addAccount(platform, handle, { priority })); }
  catch (e) { return c.json({ error: e.message }, 400); }
});
app.patch("/api/accounts/:id", async (c) => {
  try { return c.json(updateAccount(Number(c.req.param("id")), await body(c))); }
  catch (e) { return c.json({ error: e.message }, 404); }
});
app.delete("/api/accounts/:id", (c) => { removeAccount(Number(c.req.param("id"))); return c.json({ ok: true }); });
app.get("/api/accounts/:id/posts", (c) => {
  const id = Number(c.req.param("id"));
  const account = db.prepare("SELECT * FROM accounts WHERE id=?").get(id);
  if (!account) return c.json({ error: "not found" }, 404);
  return c.json({ account, items: rankFeed({ accountId: id }).slice(0, 60).map((x) => present(x)) });
});
app.post("/api/accounts/:id/refresh", async (c) => {
  const a = db.prepare("SELECT * FROM accounts WHERE id=?").get(Number(c.req.param("id")));
  if (!a) return c.json({ error: "not found" }, 404);
  return c.json(await pollAccount(a));
});

// ------------------------------------------------------------------ import
app.get("/api/import/monitor", (c) => c.json({ accounts: monitorAccounts() }));
app.post("/api/import", async (c) => {
  const { type, text, platform } = await body(c);
  let list;
  try {
    if (type === "monitor") list = monitorAccounts().map((a) => ({ platform: "x", handle: a.handle }));
    else if (type === "list") list = parseList(text, platform || "x");
    else if (type === "instagram_export") list = parseInstagramExport(text);
    else if (type === "opml") list = parseOpml(text);
    else return c.json({ error: "Unknown import type" }, 400);
  } catch (e) { return c.json({ error: `Couldn't read that file: ${e.message}` }, 400); }
  return c.json(await importMany(list));
});

// ------------------------------------------------------------------ sample data (prototype)
app.post("/api/samples", async (c) => c.json(await seedSamples()));
app.delete("/api/samples", (c) => { removeSamples(); return c.json({ ok: true }); });

// ------------------------------------------------------------------ instagram source setup
app.post("/api/instagram/config", async (c) => {
  const { mode, igGraphToken, igGraphUserId, instaloaderUser, instaloaderSessionFile } = await body(c);
  if (!["off", "public", "graph", "instaloader"].includes(mode)) return c.json({ error: "Unknown mode" }, 400);
  const patch = {};
  if (igGraphToken) patch.igGraphToken = String(igGraphToken).trim();
  if (igGraphUserId) patch.igGraphUserId = String(igGraphUserId).trim();
  if (instaloaderUser) patch.instaloaderUser = String(instaloaderUser).trim();
  if (instaloaderSessionFile !== undefined) patch.instaloaderSessionFile = String(instaloaderSessionFile).trim();
  if (Object.keys(patch).length) setSecrets(patch);
  updateSettings({ instagram: { mode } });
  db.prepare("UPDATE accounts SET next_fetch_at=0, fail_count=0 WHERE platform='instagram'").run();
  return c.json({ ok: true, secrets: secretStatus() });
});

// ------------------------------------------------------------------ web app
if (existsSync(WEB_DIST)) {
  const root = relative(process.cwd(), WEB_DIST) || ".";
  app.use("/assets/*", async (c, next) => { await next(); c.header("cache-control", "public, max-age=31536000, immutable"); });
  app.use("/*", serveStatic({ root }));
  app.get("*", (c) => c.html(readFileSync(resolve(WEB_DIST, "index.html"), "utf8")));
} else {
  app.get("/", (c) => c.text("Web app not built yet. Run: npm run build"));
}

// ------------------------------------------------------------------ start
const port = Number(process.env.PORT || 8790);
const hostname = process.env.HOST || "127.0.0.1";
if (process.env.FOLO_NO_LISTEN !== "1") {
  serve({ fetch: app.fetch, port, hostname }, (info) => console.log(`Folo Personal on http://${info.address}:${info.port}`));
  if (process.env.FOLO_NO_INGEST !== "1") { startIngest(); startCloudSync(); }
  setInterval(decayAffinities, 24 * 3600_000);
}

export default app;
