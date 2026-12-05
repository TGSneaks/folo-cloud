// Content filter: hand-written signals -> a small logistic model that learns from "Not interested",
// likes and saves. Optional local-AI labels (Ollama) are folded in as extra features.
import { getKV, setKV } from "./db.js";
import { normalize, emojiCount, capsRatio, sigmoid } from "./text.js";

const rx = (parts) => new RegExp(parts.join("|"), "i");

const P = {
  tiktok: rx([
    // Signs of a re-uploaded TikTok, not the word itself: news *about* TikTok is fine.
    String.raw`tiktok\.com`, String.raw`vm\.tiktok`, String.raw`\b(?:via|from|on|cr:?|credit:?|source:?) tik ?tok\b`, String.raw`\btik ?tok:\s*@`,
    String.raw`#tiktok\b`, String.raw`#fyp\b`, String.raw`#foryou(page)?\b`,
    String.raw`#viral\b`, String.raw`\(tt\)|\btt:\s*@`, String.raw`#trending\b`, String.raw`#capcut\b`,
  ]),
  reaction: rx([
    String.raw`\breacts? to\b`, String.raw`\breaction\b`, String.raw`\breacting\b`, String.raw`\bnah+ (?:bro|man)\b`,
    String.raw`\bbro (?:really|thought|is|said)\b`, String.raw`\bi can'?t (?:stop )?(?:breathe|😭|💀)`, String.raw`\bcrying\b.*😭`,
    String.raw`\bhis (?:reaction|face)\b`, String.raw`\bthe way (?:he|she|they)\b`, String.raw`\bnot the\b.*😭`,
  ]),
  bait: rx([
    String.raw`\b(?:like|rt|retweet|repost|share) (?:if|for|this if)\b`, String.raw`\bfollow (?:for|me for) more\b`,
    String.raw`\b(?:comment|reply|drop) (?:below|a|your)\b`, String.raw`\btag (?:a|your) (?:friend|bestie|homie)\b`,
    String.raw`\bwho else\b`, String.raw`\bbe honest\b`, String.raw`\bonly real ones\b`, String.raw`\byou won'?t believe\b`,
    String.raw`\bwait for it\b`, String.raw`\bwhich one (?:are you|would you)\b`, String.raw`\bagree\s*\?\s*$`,
    String.raw`\bthoughts\s*\?\s*$`, String.raw`\bratio\b`, String.raw`\bunpopular opinion\b`, String.raw`\bhot take\b`,
    String.raw`\bsay (?:something|nothing) (?:wrong|bad)\b`, String.raw`\bwrong answers only\b`, String.raw`\b(?:a|an)?\s*w or (?:an? )?l\b`,
  ]),
  brainrot: rx([
    String.raw`\bskibidi\b`, String.raw`\brizz(?:ler)?\b`, String.raw`\bgyatt?\b`, String.raw`\bsigma\b`, String.raw`\bohio\b`,
    String.raw`\bfanum\b`, String.raw`\bmewing\b`, String.raw`\b(?:\+|-)?\d*k? ?aura\b`, String.raw`\bbrain ?rot\b`, String.raw`\bnpc\b`,
    String.raw`\bcooked\b`, String.raw`\bfr fr\b`, String.raw`\bno cap\b`, String.raw`\bbussin\b`, String.raw`\bdelulu\b`, String.raw`\blooksmax`,
    String.raw`💀{2,}`, String.raw`😭{3,}`, String.raw`🤣{3,}`,
  ]),
  spam: rx([
    String.raw`\bairdrop\b`, String.raw`\bgiveaway\b`, String.raw`\bto win\b`, String.raw`\bdm (?:me|us) (?:for|to)\b`,
    String.raw`\bcrypto\b.*\b(?:pump|gem|1000x|100x)\b`, String.raw`\b(?:1000|100)x\b`,
    String.raw`\bonlyfans\b`, String.raw`\bfree (?:robux|vbucks|v-bucks|followers)\b`,
    String.raw`\bclick (?:the )?link\b`, String.raw`\blink in (?:bio|comments)\b.*\b(?:\$|money|earn|cash)\b`,
    String.raw`\bearn \$?\d+`, String.raw`\bpassive income\b`,
  ]),
  // Creator-code footers and ad disclosures: a mild promo signal, counted once however many appear,
  // so a real news post that ends in "use code X #ad" is demoted at most, not hidden.
  promo: rx([
    String.raw`\b(?:use (?:my )?|promo |creator )code\b`, String.raw`\bsupport me\b`, String.raw`\bsponsored\b`, String.raw`#ad\b`, String.raw`#sponsored\b`,
  ]),
  meme: rx([
    String.raw`^\s*pov\b`, String.raw`\bme when\b`, String.raw`\bwhen you\b`, String.raw`\bnobody:\s`, String.raw`#memes?\b`,
    String.raw`\bmeme\b`, String.raw`\bbe like\b`, String.raw`\bthat one\b.*\bfriend\b`, String.raw`\bbig if true\b`,
  ]),
  informative: rx([
    String.raw`\bbreaking\b`, String.raw`\bjust in\b`, String.raw`\bannounc`, String.raw`\bconfirm`, String.raw`\breleas`, String.raw`\blaunch`,
    String.raw`\btrailer\b`, String.raw`\breveal`, String.raw`\bpatch notes?\b`, String.raw`\bupdate\b`, String.raw`\bv?\d+\.\d+(?:\.\d+)?\b`,
    String.raw`\breport(?:s|ed|ing)?\b`, String.raw`\bsources?\b`, String.raw`\bofficial(?:ly)?\b`, String.raw`\bgameplay\b`, String.raw`\bdemo\b`,
    String.raw`\bhow to\b`, String.raw`\bexplain`, String.raw`\bguide\b`, String.raw`\bbenchmark`, String.raw`\breview\b`, String.raw`\bleak`,
    String.raw`\bdelay`, String.raw`\bsigns?\b`, String.raw`\btraded?\b`, String.raw`\bacquir`, String.raw`\bservers?\b`, String.raw`\boutage\b`,
    String.raw`\bseason \d+\b`, String.raw`\bchapter \d+\b`, String.raw`\bstudy\b`, String.raw`\bresearch\b`, String.raw`\bmodel\b`, String.raw`\bavailable\b`,
    String.raw`\bnow live\b`, String.raw`\bout now\b`, String.raw`\bpre-?order`, String.raw`\bdeal\b`, String.raw`\bvs\.?\b`, String.raw`\bscore\b`,
  ]),
};

// Feature order is fixed: the learned weights are stored by name.
export const FEATURES = [
  "tiktok", "vertical_short_video", "reaction", "bait", "brainrot", "spam", "meme", "repeat_image",
  "emoji_density", "caps", "hashtags", "mentions", "informative", "article_link", "long_text",
  "llm_unwanted", "llm_informative", "watermark",
];

// Prior weights encode the initial policy; feedback nudges them over time.
const PRIOR = {
  bias: -3.2,
  tiktok: 3.4, vertical_short_video: 0.7, reaction: 2.6, bait: 3.0, brainrot: 3.2, spam: 3.6, meme: 1.5,
  repeat_image: 3.0, emoji_density: 1.3, caps: 0.6, hashtags: 1.3, mentions: 0.6, informative: -2.6,
  article_link: -0.9, long_text: -0.8, llm_unwanted: 3.2, llm_informative: -2.2, watermark: 3.4,
};

// Which suppression category a feature belongs to (for settings toggles and labels).
const CATEGORY_OF = {
  tiktok: "tiktok_repost", watermark: "tiktok_repost", vertical_short_video: "tiktok_repost",
  reaction: "reaction", bait: "engagement_bait", brainrot: "brainrot", spam: "spam",
  meme: "repetitive_meme", repeat_image: "repetitive_meme", emoji_density: "brainrot", hashtags: "spam", mentions: "spam",
};

const LLM_UNWANTED = new Set(["tiktok_repost", "brainrot", "reaction", "engagement_bait", "spam", "meme", "low_quality"]);
const LLM_GOOD = new Set(["news", "announcement", "trailer", "demonstration", "informative", "discussion", "analysis"]);

const hit = (re, s) => (re.test(s) ? 1 : 0);
// Several distinct cues are stronger evidence than one: 1 cue = 0.75, 2 = 1.5 (capped).
const cues = (re, s) => Math.min(1.5, new Set((s.match(new RegExp(re.source, "gi")) || []).map((m) => m.toLowerCase())).size * 0.75);
const STRONG = new Set(["bait", "spam", "brainrot", "reaction"]);

/** Extracts the 0..1 feature vector for a post. `extra` supplies repeat_image / llm / watermark. */
export function extractFeatures(post, extra = {}) {
  const raw = post.text || "";
  const text = normalize(raw);
  const media = post.media || [];
  const video = media.find((m) => m.type === "video");
  const ratio = video && video.width && video.height ? video.height / video.width : 0;
  const words = text.split(/\s+/).filter(Boolean).length;
  const emojis = emojiCount(raw);
  const hashtags = (raw.match(/#\w+/g) || []).length;
  const mentions = (raw.match(/@\w+/g) || []).length;
  const links = raw.match(/https?:\/\/\S+/g) || [];
  const articleLink = links.some((l) => !/(?:x|twitter|tiktok|instagram|t)\.(?:com|co)\//i.test(l));
  const llm = extra.llm || null;

  const f = {
    tiktok: Math.max(hit(P.tiktok, raw), hit(/tiktok/i, (media.map((m) => m.url).join(" ")))),
    vertical_short_video: video && ratio >= 1.6 && (video.duration || 0) > 0 && video.duration <= 75 ? 1 : 0,
    reaction: cues(P.reaction, raw),
    bait: cues(P.bait, raw),
    brainrot: cues(P.brainrot, raw),
    spam: cues(P.spam, raw) + 0.5 * hit(P.promo, raw),
    meme: media.length && words <= 14 ? Math.max(hit(P.meme, raw), emojis >= 2 && words <= 6 ? 0.6 : 0) : 0,
    repeat_image: extra.repeatImage ? 1 : 0,
    emoji_density: Math.min(1, emojis / Math.max(4, words)),
    caps: capsRatio(raw) > 0.6 ? 1 : 0,
    hashtags: Math.min(1, Math.max(0, hashtags - 3) / 5),
    mentions: Math.min(1, Math.max(0, mentions - 3) / 5),
    informative: Math.min(1, (text.match(new RegExp(P.informative.source, "gi")) || []).length / 2),
    article_link: articleLink ? 1 : 0,
    long_text: words >= 40 ? 1 : 0,
    llm_unwanted: llm ? (LLM_UNWANTED.has(llm.category) ? 1 : 0) * (1 - (llm.quality ?? 0.5)) * 2 : 0,
    llm_informative: llm ? (LLM_GOOD.has(llm.category) ? 1 : 0) * (llm.quality ?? 0.5) : 0,
    watermark: extra.watermark ? 1 : 0,
  };
  for (const k of FEATURES) f[k] = Math.max(0, Math.min(STRONG.has(k) ? 1.5 : 1, Number(f[k]) || 0));
  return f;
}

export function getModel() {
  return { ...PRIOR, ...getKV("filter_model", {}) };
}

/** Scores a feature vector. Disabled categories are ignored. Returns {score, label, reasons}. */
export function classify(features, settings) {
  const w = getModel();
  const enabled = settings.filter.categories;
  let z = w.bias;
  const contributions = [];
  for (const k of FEATURES) {
    const cat = CATEGORY_OF[k];
    if (cat && enabled[cat] === false) continue;
    const c = (w[k] ?? 0) * features[k];
    z += c;
    if (c > 0.4) contributions.push([k, c]);
  }
  const score = sigmoid(z);
  contributions.sort((a, b) => b[1] - a[1]);
  const top = contributions[0]?.[0];
  const label = score >= 0.35 && top ? CATEGORY_OF[top] || top : "ok";
  return { score, label, reasons: contributions.slice(0, 3).map(([k]) => k) };
}

/** Thresholds derived from strictness (0 lenient .. 1 strict). */
export function thresholds(settings) {
  const s = settings.filter.strictness;
  return { hide: 0.82 - 0.25 * s, demote: 0.6 - 0.25 * s };
}

/**
 * Online logistic-regression update. y = 1 means "unwanted" (Not interested), 0 means "wanted"
 * (liked, saved, read for a long time). Weights stay near their priors via L2 shrinkage.
 */
export function learnFilter(features, y, rate = 0.2) {
  const w = getModel();
  let z = w.bias;
  for (const k of FEATURES) z += (w[k] ?? 0) * (features[k] || 0);
  const err = y - sigmoid(z);
  const learned = getKV("filter_model", {});
  const upd = (k, x) => {
    const cur = w[k] ?? 0;
    const next = cur + rate * err * x - 0.01 * (cur - (PRIOR[k] ?? 0));
    learned[k] = Math.max(-8, Math.min(8, next));
  };
  upd("bias", 0.3);
  for (const k of FEATURES) if (features[k]) upd(k, features[k]);
  setKV("filter_model", learned);
}

export const _test = { P };
