import { getKV, setKV, bumpVersion } from "./db.js";

export const DEFAULT_SETTINGS = {
  weights: {            // ranking blend; normalised to sum 1 at scoring time
    relevance: 0.30,
    recency: 0.25,
    importance: 0.25,
    engagement: 0.10,
    preferred: 0.10,
  },
  recencyHalfLifeHours: 8,
  maxAgeHours: 96,        // older posts only appear in account feeds
  authorDiversity: { decay: 0.55, floor: 0.25 }, // like X's AuthorDiversityScorer
  breakingBoost: 0.25,    // added to very important, very fresh posts
  seenPenalty: 0.45,      // multiplier for posts already viewed on any device
  filter: {
    strictness: 0.5,      // 0 lenient .. 1 strict; shifts hide/demote thresholds
    categories: {         // which kinds of content to suppress
      tiktok_repost: true, brainrot: true, reaction: true, engagement_bait: true,
      spam: true, repetitive_meme: true, duplicate_news: true,
    },
    mutedWords: [],
  },
  ai: {
    enabled: true,                // local Ollama only; never a paid API
    url: "http://127.0.0.1:11434",
    model: "qwen2.5:7b",          // general instruct model, ~5 GB of VRAM while loaded
    visionModel: "",              // optional, e.g. "moondream" for watermark checks
    keepAlive: "3m",              // Ollama unloads the model this long after the last request
    pauseWhileGaming: true,       // stop AI work (and unload) while a game or heavy GPU load is running
    gamingProcesses: [],          // extra .exe names to treat as games
  },
  fetch: {
    xIntervalMinutes: 10,
    instagramIntervalMinutes: 60, // keep long to avoid rate limits
    rssIntervalMinutes: 20,
  },
  instagram: {
    mode: "public",               // 'off' | 'public' (no login) | 'graph' (official Business Discovery) | 'instaloader'
    graphVersion: "v23.0",
  },
};

function merge(base, over) {
  if (Array.isArray(base) || typeof base !== "object" || base === null) return over === undefined ? base : over;
  const out = { ...base };
  for (const k of Object.keys(over || {})) out[k] = k in base ? merge(base[k], over[k]) : over[k];
  return out;
}

export function getSettings() {
  return merge(DEFAULT_SETTINGS, getKV("settings", {}));
}

export function updateSettings(patch) {
  const next = merge(getSettings(), patch);
  // Clamp the numbers a client can set.
  for (const k of Object.keys(next.weights)) next.weights[k] = Math.max(0, Math.min(1, Number(next.weights[k]) || 0));
  next.filter.strictness = Math.max(0, Math.min(1, Number(next.filter.strictness) || 0));
  next.recencyHalfLifeHours = Math.max(1, Math.min(72, Number(next.recencyHalfLifeHours) || 8));
  setKV("settings", next);
  bumpVersion();
  return next;
}
