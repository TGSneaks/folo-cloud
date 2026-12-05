// Media proxy + disk cache. Instagram's CDN refuses cross-site embedding, so its media is served
// through here; X images can load directly. Only allow-listed HTTPS hosts are fetched (no SSRF).
import { createHash } from "node:crypto";
import { mkdirSync, existsSync, readFileSync, writeFileSync, statSync, readdirSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { DATA_DIR, APP_DIR } from "./db.js";

const CACHE_DIR = resolve(DATA_DIR, "media");
mkdirSync(CACHE_DIR, { recursive: true });

const ALLOWED = [/\.twimg\.com$/, /\.cdninstagram\.com$/, /\.fbcdn\.net$/, /(^|\.)ytimg\.com$/, /(^|\.)fxtwitter\.com$/,
  /(^|\.)fixupx\.com$/, /(^|\.)instagram\.com$/, /(^|\.)githubusercontent\.com$/];
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) folo-personal/0.1";
const MAX_CACHE_BYTES = 1.5 * 1024 ** 3;

export function isAllowed(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && ALLOWED.some((re) => re.test(u.hostname));
  } catch { return false; }
}

/** Should the browser load this media through our proxy rather than directly? */
export function needsProxy(url) {
  try { const h = new URL(url).hostname; return /cdninstagram\.com$|fbcdn\.net$/.test(h); } catch { return false; }
}

const keyOf = (url) => createHash("sha1").update(url).digest("hex");

export async function fetchMediaBytes(url, cap = 15_000_000) {
  if (/^\/samples\/[\w.-]+$/.test(url)) return readFileSync(resolve(APP_DIR, "web", "public", url.slice(1)));
  if (!isAllowed(url)) throw new Error("host not allowed");
  const file = resolve(CACHE_DIR, keyOf(url));
  if (existsSync(file)) return readFileSync(file);
  const r = await fetch(url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const len = Number(r.headers.get("content-length") || 0);
  if (len > cap) throw new Error("too large");
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > cap) throw new Error("too large");
  writeFileSync(file, buf);
  writeFileSync(file + ".type", r.headers.get("content-type") || "application/octet-stream");
  return buf;
}

/** Hono handler: GET /m?u=<url>. Images are cached; videos are streamed with Range support. */
export async function mediaHandler(c) {
  const url = c.req.query("u");
  if (!url || !isAllowed(url)) return c.text("forbidden", 403);
  const isVideo = /\.mp4(\?|$)|video/i.test(url) && !/\.(jpe?g|png|webp)(\?|$)/i.test(url);
  if (!isVideo) {
    try {
      const buf = await fetchMediaBytes(url);
      const type = existsSync(resolve(CACHE_DIR, keyOf(url) + ".type"))
        ? readFileSync(resolve(CACHE_DIR, keyOf(url) + ".type"), "utf8") : "image/jpeg";
      return new Response(buf, { headers: { "content-type": type, "cache-control": "public, max-age=604800, immutable" } });
    } catch (e) {
      return c.text(`media unavailable: ${e.message}`, 502);
    }
  }
  const headers = { "user-agent": UA };
  const range = c.req.header("range");
  if (range) headers.range = range;
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(60_000) }).catch(() => null);
  if (!r || (!r.ok && r.status !== 206)) return c.text("media unavailable", 502);
  const out = new Headers({ "cache-control": "public, max-age=86400" });
  for (const h of ["content-type", "content-length", "content-range", "accept-ranges"]) {
    const v = r.headers.get(h);
    if (v) out.set(h, v);
  }
  return new Response(r.body, { status: r.status, headers: out });
}

/** Keeps the cache under its size limit by deleting the oldest files. */
export function pruneMediaCache() {
  const files = readdirSync(CACHE_DIR).filter((f) => !f.endsWith(".type"))
    .map((f) => { const p = resolve(CACHE_DIR, f); const s = statSync(p); return { p, size: s.size, t: s.mtimeMs }; })
    .sort((a, b) => a.t - b.t);
  let total = files.reduce((n, f) => n + f.size, 0);
  for (const f of files) {
    if (total <= MAX_CACHE_BYTES) break;
    try { unlinkSync(f.p); unlinkSync(f.p + ".type"); } catch { /* already gone */ }
    total -= f.size;
  }
}
