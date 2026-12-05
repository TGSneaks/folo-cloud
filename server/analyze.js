// Content understanding for newly ingested posts: tokens, filter features, importance,
// duplicate-news clusters and repeated images. Local AI enriches posts in the background.
import sharp from "sharp";
import { db, json } from "./db.js";
import { getSettings } from "./settings.js";
import { extractFeatures, classify } from "./filter.js";
import { uniqueTokens, entities, jaccard, overlapCoefficient, normalize } from "./text.js";
import { classifyText, detectWatermark, ollamaHealth } from "./llm.js";
import { fetchMediaBytes } from "./media.js";

const BREAKING = /\bbreaking\b|🚨|\bjust in\b|\bdeveloping\b|\bconfirmed\b|\bofficial(?:ly)?\b/i;
const NEWSY = /\bannounc|\breleas|\btrailer\b|\breveal|\bpatch notes?\b|\bout now\b|\blaunch|\bdelay|\bleak|\breport|\bsigns?\b|\btraded?\b|\bacquir|\boutage\b|\bdown\b|\bdead\b|\bdies\b|\bpasses away\b|\bwins?\b|\bsuspend|\bbanned\b|\blawsuit\b|\bavailable now\b|\bnow live\b/gi;

const recentStmt = db.prepare(
  `SELECT id, account_id, tokens, text, cluster_id, image_hash, created_at FROM posts
   WHERE created_at > ? AND id != ? ORDER BY created_at DESC LIMIT 1500`);
const updStmt = db.prepare(
  `UPDATE posts SET tokens=?, features=?, filter_score=?, filter_label=?, filter_reasons=?, importance=?, cluster_id=?, image_hash=COALESCE(?, image_hash)
   WHERE id=?`);

/** 256-bit difference hash of an image (16x16 gradient signs), as 64 hex chars. */
export async function dHash(bytes) {
  const N = 16;
  const px = await sharp(bytes, { failOn: "none" }).greyscale().resize(N + 1, N, { fit: "fill" }).raw().toBuffer();
  let bits = "";
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) bits += px[y * (N + 1) + x] > px[y * (N + 1) + x + 1] ? "1" : "0";
  const ones = bits.split("1").length - 1;
  if (ones < 8 || ones > 248) return null; // flat or gradient-only images carry too little information
  return BigInt("0b" + bits).toString(16).padStart(64, "0");
}
export function hamming(a, b) {
  if (!a || !b || a.length !== b.length) return Infinity;
  let x = BigInt("0x" + a) ^ BigInt("0x" + b), n = 0;
  while (x) { n += Number(x & 1n); x >>= 1n; }
  return n;
}
const SAME_IMAGE = 12; // of 256 bits; re-encodes of one picture differ by < 10

function ruleImportance(text, clusterAccounts) {
  let s = 0;
  if (BREAKING.test(text)) s += 0.45;
  s += Math.min(0.45, ((text.match(NEWSY) || []).length) * 0.18);
  if (clusterAccounts >= 2) s += 0.15 + Math.min(0.3, (clusterAccounts - 2) * 0.1);
  return Math.min(1, s);
}

/** Finds an existing story cluster this post belongs to (same news covered by others). */
function findCluster(post, toks, ents, recent) {
  if (toks.length < 5) return null;
  const textKey = normalize(post.text).replace(/\W+/g, " ").trim();
  for (const r of recent) {
    const rt = json(r.tokens, []);
    if (rt.length < 5) continue;
    if (textKey.length > 30 && normalize(r.text).replace(/\W+/g, " ").trim() === textKey) return r.cluster_id || r.id;
    const j = jaccard(toks, rt);
    const re = entities(r.text);
    const shared = ents.filter((e) => re.includes(e)).length;
    const eo = overlapCoefficient(ents, re);
    if (j >= 0.38 || (shared >= 3 && eo >= 0.6) || (j >= 0.22 && shared >= 2 && eo >= 0.5)) return r.cluster_id || r.id;
  }
  return null;
}

/** Synchronous-ish analysis run on ingest. Image hashing happens when bytes are available. */
export async function analyzePost(postId) {
  const row = db.prepare("SELECT * FROM posts WHERE id=?").get(postId);
  if (!row) return;
  const settings = getSettings();
  const post = { ...row, media: json(row.media, []) };
  const toks = uniqueTokens(post.text);
  const ents = entities(post.text);
  const since = post.created_at - 36 * 3600_000;
  // Duplicate coverage means *other* accounts reporting the same story. An account's own follow-ups
  // (a second leak, an updated price) stay separate; author diversity already stops one account flooding.
  const recent = recentStmt.all(since, post.id)
    .filter((r) => r.created_at <= post.created_at + 36 * 3600_000 && r.account_id !== post.account_id);

  // Perceptual hash of the first image (or video poster) to catch repeated memes and cross-posts.
  let hash = row.image_hash;
  let repeatImage = false;
  const firstVisual = post.media.find((m) => m.type === "image")?.url || post.media.find((m) => m.preview)?.preview;
  if (!hash && firstVisual) {
    try { hash = await dHash(await fetchMediaBytes(firstVisual, 6_000_000)); } catch { hash = null; }
  }
  let clusterId = row.cluster_id || findCluster(post, toks, ents, recent);
  if (hash) {
    const others = db.prepare(
      "SELECT id, account_id, image_hash, cluster_id, text, tokens, created_at FROM posts WHERE image_hash IS NOT NULL AND id != ? AND created_at BETWEEN ? AND ?",
    ).all(post.id, post.created_at - 21 * 86400_000, post.created_at);
    for (const o of others) {
      if (hamming(o.image_hash, hash) > SAME_IMAGE) continue;
      if (post.created_at - o.created_at > 48 * 3600_000) {
        // The same picture days later is recycled content (reposted memes, old clips passed off as new),
        // unless an account is reusing its own graphic with a real caption (a playlist banner, a logo).
        if (o.account_id !== post.account_id || post.text.length < 60) repeatImage = true;
      } else if (!clusterId && o.account_id !== post.account_id) {
        // Another account posting the same picture the same day is coverage of the same story (a leak,
        // an official image), so collapse it into one card rather than penalising it. Short captions like
        // "NEW LEGO PASS" carry few words, so the image decides; longer ones must also share words.
        const short = post.text.length < 80 || o.text.length < 80;
        if (short || jaccard(toks, json(o.tokens, [])) >= 0.1) clusterId = o.cluster_id || o.id;
      }
    }
  }

  const stored = json(row.llm, null);
  const llm = stored && !stored.failed ? stored : null;
  const features = extractFeatures(post, { repeatImage, llm, watermark: json(row.features, {})?.watermark });
  const verdict = classify(features, settings);
  const clusterAccounts = clusterId
    ? new Set(db.prepare("SELECT account_id FROM posts WHERE cluster_id=? OR id=?").all(clusterId, clusterId).map((r) => r.account_id).concat(post.account_id)).size
    : 1;
  let importance = ruleImportance(post.text, clusterAccounts);
  if (llm) importance = 0.5 * importance + 0.5 * llm.importance;

  updStmt.run(JSON.stringify(toks), JSON.stringify(features), verdict.score, verdict.label,
    JSON.stringify(verdict.reasons), importance, clusterId, hash, post.id);
  if (clusterId && clusterId !== post.id) {
    // Make sure the original representative carries the cluster id as well.
    db.prepare("UPDATE posts SET cluster_id=? WHERE id=? AND cluster_id IS NULL").run(clusterId, clusterId);
  }
}

// ---------------------------------------------------------------- background AI enrichment
let running = false;
// When Ollama is busy (a game on the GPU, another app's request) calls time out; back off instead of
// marking every post as failed, and only give up on a post after it fails twice.
let cooldownUntil = 0;
const attempts = new Map();
export async function enrichWithAI(limit = 25) {
  if (running || Date.now() < cooldownUntil) return 0;
  const health = await ollamaHealth();
  if (!health.ok) return 0;
  running = true;
  let done = 0;
  try {
    const rows = db.prepare(
      `SELECT p.*, a.display_name, a.handle FROM posts p JOIN accounts a ON a.id=p.account_id
       WHERE p.llm IS NULL AND p.created_at > ? ORDER BY p.created_at DESC LIMIT ?`,
    ).all(Date.now() - 4 * 86400_000, limit);
    for (const row of rows) {
      const post = { ...row, media: json(row.media, []) };
      let result = null;
      try { result = await classifyText(post, row.display_name || row.handle); }
      catch {
        // Ollama unreachable or too slow right now: pause, retry this post later, give up after two tries.
        const n = (attempts.get(row.id) || 0) + 1;
        attempts.set(row.id, n);
        if (n >= 2) { db.prepare("UPDATE posts SET llm=? WHERE id=?").run(JSON.stringify({ category: "unknown", failed: true }), row.id); attempts.delete(row.id); }
        cooldownUntil = Date.now() + 5 * 60_000;
        break;
      }
      const feats = json(row.features, {});
      if (health.vision && post.media.some((m) => m.type === "video" && m.preview)) {
        try {
          const bytes = await fetchMediaBytes(post.media.find((m) => m.preview).preview, 4_000_000);
          feats.watermark = (await detectWatermark(bytes)) ? 1 : 0;
          db.prepare("UPDATE posts SET features=? WHERE id=?").run(JSON.stringify(feats), row.id);
        } catch { /* optional */ }
      }
      attempts.delete(row.id);
      if (!result) { // the model answered but not usefully; keep the rule-based verdict for this post
        db.prepare("UPDATE posts SET llm=? WHERE id=?").run(JSON.stringify({ category: "unknown", failed: true }), row.id);
        continue;
      }
      db.prepare("UPDATE posts SET llm=? WHERE id=?").run(JSON.stringify(result), row.id);
      await analyzePost(row.id);
      done++;
    }
  } finally { running = false; }
  return done;
}
