// Small, dependency-free text helpers shared by filtering, ranking and de-duplication.

const STOP = new Set(`a an the and or but if then so of to in on at by for with from as is are was were be been being
it its this that these those there here i you he she we they me him her us them my your his our their what which who whom
whose when where why how all any both each few more most other some such no nor not only own same than too very can will
just don should now do does did doing have has had having would could about into over after before again further once up down
out off under above below between through during new via rt amp get got go going one two also like still even much many
im its it's i'm dont don't cant can't wont won't youre you're thats that's lol lmao omg yeah yes really today tonight
https http www com co t`.split(/\s+/));

export function normalize(text) {
  return (text || "")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/&amp;/g, "&")
    .toLowerCase()
    .normalize("NFKD").replace(/[̀-ͯ]/g, "");
}

/** Salient lower-case tokens: words (3+ chars), #hashtags and @mentions, minus stop words. */
export function tokens(text) {
  const out = [];
  for (const m of normalize(text).matchAll(/[#@]?[a-z0-9][a-z0-9_'-]{1,}/g)) {
    let t = m[0].replace(/'s$/, "").replace(/^'+|'+$/g, "");
    if (t.length < 3 && !/^\d/.test(t)) continue;
    if (STOP.has(t)) continue;
    out.push(t);
  }
  return out;
}

export function uniqueTokens(text, limit = 24) {
  return [...new Set(tokens(text))].slice(0, limit);
}

/** Capitalised multi-word names and numbers: a cheap stand-in for named-entity recognition. */
export function entities(text) {
  const set = new Set();
  const clean = (text || "").replace(/https?:\/\/\S+/g, " ");
  for (const m of clean.matchAll(/\b(?:[A-Z][\w'’.-]*|[A-Z]{2,}\d*)(?:\s+(?:[A-Z][\w'’.-]*|of|the|\d+))*\b/g)) {
    const e = m[0].replace(/\s+(of|the)$/i, "").trim();
    if (e.length < 3) continue;
    if (/^(The|This|That|It|I|We|You|He|She|They|BREAKING|JUST|NEW|UPDATE|RT)$/i.test(e)) continue;
    set.add(e.toLowerCase());
  }
  for (const m of clean.matchAll(/\b\d+(?:[.,]\d+)?\s?(?:%|k|m|b|million|billion|gb|tb|fps|hz)?\b/gi)) {
    if (m[0].length >= 2) set.add(m[0].toLowerCase().replace(/\s/g, ""));
  }
  return [...set];
}

export function jaccard(a, b) {
  if (!a.length || !b.length) return 0;
  const A = new Set(a), B = new Set(b);
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

export function overlapCoefficient(a, b) {
  if (!a.length || !b.length) return 0;
  const A = new Set(a), B = new Set(b);
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / Math.min(A.size, B.size);
}

const EMOJI = /\p{Extended_Pictographic}/gu;
export function emojiCount(text) { return ((text || "").match(EMOJI) || []).length; }

export function capsRatio(text) {
  const letters = (text || "").replace(/https?:\/\/\S+/g, "").match(/[A-Za-z]/g) || [];
  if (letters.length < 12) return 0;
  return letters.filter((c) => c === c.toUpperCase()).length / letters.length;
}

export const sigmoid = (x) => 1 / (1 + Math.exp(-x));
export const clamp01 = (x) => Math.max(0, Math.min(1, x));
