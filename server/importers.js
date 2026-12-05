// Importers for followed accounts. Read-only with respect to other systems: the Telegram monitor's
// config files are only read, never modified, and its bot token is never touched.
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { addAccount } from "./accounts.js";

export const MONITOR_DIR = process.env.FOLO_MONITOR_DIR || "D:\\Bots & Codes\\Tiktok Notis\\news-notifier";
const MONITOR_FILES = ["config.json", "creator-sports.json", "tech-ai.json", "anime.json"];

/** Handles followed by the existing X -> Telegram news watcher, with their category. */
export function monitorAccounts(dir = MONITOR_DIR) {
  const found = new Map();
  for (const f of MONITOR_FILES) {
    const p = resolve(dir, f);
    if (!existsSync(p)) continue;
    let cfg;
    try { cfg = JSON.parse(readFileSync(p, "utf8")); } catch { continue; }
    const lists = [];
    if (Array.isArray(cfg.accounts)) lists.push([cfg.label || f, cfg.accounts]);
    for (const [cat, accs] of Object.entries(cfg.categories || {})) lists.push([cat, accs]);
    for (const [cat, accs] of lists) for (const h of accs) {
      if (typeof h === "string" && /^[A-Za-z0-9_]{1,15}$/.test(h) && !found.has(h.toLowerCase())) found.set(h.toLowerCase(), { handle: h, category: cat, file: f });
    }
  }
  return [...found.values()];
}

/** Parses "@user", "ig:user", "x:user", profile URLs, or feed URLs, one per line or comma-separated. */
export function parseList(text, defaultPlatform = "x") {
  const out = [];
  for (let raw of String(text || "").split(/[\n,]+/)) {
    raw = raw.trim();
    if (!raw) continue;
    let platform = defaultPlatform;
    const pre = /^(x|twitter|ig|insta|instagram|rss):\s*(.+)$/i.exec(raw);
    if (pre) { platform = { x: "x", twitter: "x", ig: "instagram", insta: "instagram", instagram: "instagram", rss: "rss" }[pre[1].toLowerCase()]; raw = pre[2].trim(); }
    else if (/instagram\.com\//i.test(raw)) platform = "instagram";
    else if (/(?:x|twitter)\.com\//i.test(raw)) platform = "x";
    else if (/^https?:\/\//i.test(raw)) platform = "rss";
    out.push({ platform, handle: raw });
  }
  return out;
}

/** Instagram "Download your information" export: following.json (old and new formats). */
export function parseInstagramExport(json) {
  const data = typeof json === "string" ? JSON.parse(json) : json;
  const rows = data.relationships_following || (Array.isArray(data) ? data : []);
  const out = [];
  for (const r of rows) {
    const s = r.string_list_data?.[0] || {};
    const handle = s.value || r.title || (s.href || "").replace(/^https?:\/\/(?:www\.)?instagram\.com\/(?:_u\/)?/i, "").replace(/\/.*$/, "");
    if (handle) out.push({ platform: "instagram", handle });
  }
  return out;
}

export function parseOpml(xml) {
  return [...String(xml).matchAll(/xmlUrl="([^"]+)"/gi)].map((m) => ({ platform: "rss", handle: m[1].replace(/&amp;/g, "&") }));
}

/** Adds many accounts without hitting the network for each one; profiles fill in on first fetch. */
export async function importMany(list) {
  let added = 0, existed = 0;
  const errors = [];
  for (const { platform, handle } of list) {
    try {
      const r = await addAccount(platform, handle, { trust: true });
      r.existed ? existed++ : added++;
    } catch (e) { errors.push(`${platform}:${handle} — ${e.message}`); }
  }
  return { added, existed, errors };
}
