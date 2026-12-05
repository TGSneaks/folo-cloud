// Story detection shared by the PC and the iPhone app: rule-based importance and duplicate-news clusters.
import { entities, jaccard, overlapCoefficient, normalize } from "./text.js";

const arr = (v) => (Array.isArray(v) ? v : (() => { try { return JSON.parse(v || "[]"); } catch { return []; } })());
export const BREAKING = /\bbreaking\b|🚨|\bjust in\b|\bdeveloping\b|\bconfirmed\b|\bofficial(?:ly)?\b/i;
export const NEWSY = /\bannounc|\breleas|\btrailer\b|\breveal|\bpatch notes?\b|\bout now\b|\blaunch|\bdelay|\bleak|\breport|\bsigns?\b|\btraded?\b|\bacquir|\boutage\b|\bdown\b|\bdead\b|\bdies\b|\bpasses away\b|\bwins?\b|\bsuspend|\bbanned\b|\blawsuit\b|\bavailable now\b|\bnow live\b/gi;

export function ruleImportance(text, clusterAccounts) {
  let s = 0;
  if (BREAKING.test(text)) s += 0.45;
  s += Math.min(0.45, ((text.match(NEWSY) || []).length) * 0.18);
  if (clusterAccounts >= 2) s += 0.15 + Math.min(0.3, (clusterAccounts - 2) * 0.1);
  return Math.min(1, s);
}

/** Finds an existing story cluster this post belongs to (same news covered by others). */
export function findCluster(post, toks, ents, recent) {
  if (toks.length < 5) return null;
  const textKey = normalize(post.text).replace(/\W+/g, " ").trim();
  for (const r of recent) {
    const rt = arr(r.tokens);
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
