// Local AI via Ollama only (http://127.0.0.1:11434). No paid or remote APIs.
import { getSettings } from "./settings.js";
import { noteAIActivity } from "./gaming.js";

const CATEGORIES = [
  "news", "announcement", "trailer", "demonstration", "informative", "discussion", "analysis",
  "meme", "reaction", "engagement_bait", "brainrot", "tiktok_repost", "spam", "low_quality", "other",
];

let available = null;     // cached health result
let checkedAt = 0;

export async function ollamaHealth() {
  const s = getSettings().ai;
  if (!s.enabled) return { ok: false, reason: "disabled" };
  if (Date.now() - checkedAt < 60_000 && available) return available;
  checkedAt = Date.now();
  try {
    const r = await fetch(`${s.url}/api/tags`, { signal: AbortSignal.timeout(3000) });
    const body = await r.json();
    const names = (body.models || []).map((m) => m.name);
    available = { ok: names.includes(s.model), models: names, model: s.model, visionModel: s.visionModel,
      vision: !!s.visionModel && names.includes(s.visionModel),
      reason: names.includes(s.model) ? undefined : `model ${s.model} not installed` };
  } catch (e) {
    available = { ok: false, reason: `Ollama not reachable: ${e.message}` };
  }
  return available;
}

async function generate(model, prompt, images) {
  const s = getSettings().ai;
  const r = await fetch(`${s.url}/api/generate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // A small context window keeps VRAM low; posts are short. keep_alive lets Ollama unload when idle.
    body: JSON.stringify({ model, prompt, images, stream: false, format: "json", keep_alive: s.keepAlive || "3m",
      options: { temperature: 0, num_predict: 120, num_ctx: 2048 } }),
    signal: AbortSignal.timeout(images ? 60_000 : 30_000),
  });
  noteAIActivity();
  if (!r.ok) throw new Error(`Ollama HTTP ${r.status}`);
  const body = await r.json();
  try { return JSON.parse(body.response); } catch { return null; } // unusable output, not an outage
}

/** Classifies one post's text. Returns {category, quality, importance} or null. */
export async function classifyText(post, accountName) {
  const health = await ollamaHealth();
  if (!health.ok) return null;
  const media = (post.media || []).map((m) => m.type).join(", ") || "none";
  const prompt = `You label social media posts for a personal news feed whose owner wants to stay informed,
not entertained. Return JSON only: {"category": one of ${JSON.stringify(CATEGORIES)},
"quality": 0..1 (how informative / worthwhile), "importance": 0..1 (how significant as news: 1 = major breaking news)}.
Use "tiktok_repost" for clips reposted from TikTok, "brainrot" for low-effort slang/shock content,
"engagement_bait" for posts fishing for likes/replies, "reaction" for reaction videos.
Game trailers, demos, announcements, patch notes, product launches and real discussion are worthwhile.

Account: ${accountName}
Attached media: ${media}
Post: """${(post.text || "").slice(0, 1200)}"""`;
  const out = await generate(health.model, prompt);
  if (!out || !CATEGORIES.includes(out.category)) return null;
  return {
    category: out.category,
    quality: Math.max(0, Math.min(1, Number(out.quality) || 0)),
    importance: Math.max(0, Math.min(1, Number(out.importance) || 0)),
    model: health.model,
  };
}

/** Optional: asks a local vision model whether a frame shows a TikTok/Reels watermark. */
export async function detectWatermark(imageBytes) {
  const health = await ollamaHealth();
  if (!health.vision) return null;
  const out = await generate(health.visionModel,
    'Does this image contain a TikTok watermark/logo or "@username" TikTok overlay? Answer JSON {"tiktok": true|false}.',
    [Buffer.from(imageBytes).toString("base64")]);
  return out && typeof out.tiktok === "boolean" ? out.tiktok : null;
}

/** Frees the GPU right away (used when a game starts). Harmless if nothing is loaded. */
export async function unloadModels() {
  const s = getSettings().ai;
  for (const model of [s.model, s.visionModel].filter(Boolean)) {
    try {
      await fetch(`${s.url}/api/generate`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, keep_alive: 0 }), signal: AbortSignal.timeout(10_000) });
    } catch { /* Ollama not running: nothing to unload */ }
  }
}
