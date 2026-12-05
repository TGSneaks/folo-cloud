// Personalised ranking. Structure follows X's open-sourced home-mixer pipeline
// (github.com/xai-org/x-algorithm): candidate source -> pre-scoring filters -> feature hydration ->
// weighted scorer -> author-diversity decay -> selection. Differences: candidates are ONLY from
// accounts you follow, and the "predicted engagement" model is replaced by transparent features
// whose blend you control (relevance, recency, importance, engagement-for-size, preferred).
import { db, json, getKV } from "./db.js";
import { getSettings } from "./settings.js";
import { thresholds } from "./filter.js";
import { sigmoid } from "./text.js";
import { needsProxy } from "./media.js";

const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

function engagementRaw(p, followers) {
  if (p.likes == null && p.reposts == null && p.replies == null) return null;
  const eng = (p.likes || 0) + 2 * (p.reposts || 0) + (p.replies || 0);
  const ageH = Math.max(0.05, (Date.now() - p.created_at) / 3600_000);
  const ageFactor = Math.max(0.15, 1 - Math.exp(-ageH / 4)); // young posts haven't had time to collect likes
  return eng / Math.max(500, followers || 0) / ageFactor;
}

function loadTokenAffinity() {
  const m = new Map();
  for (const r of db.prepare("SELECT token, w FROM token_affinity WHERE abs(w) > 0.02").all()) m.set(r.token, r.w);
  return m;
}

/** Hydrates and scores candidates. `opts.accountId` gives a single account's chronological feed. */
export function rankFeed(opts = {}) {
  const s = getSettings();
  const th = thresholds(s);
  const now = Date.now();
  const W = s.weights;
  const wSum = Object.values(W).reduce((a, b) => a + b, 0) || 1;

  const params = [];
  let where = "a.muted = 0 AND h.post_id IS NULL";
  if (opts.accountId) { where = "a.id = ? AND h.post_id IS NULL"; params.push(opts.accountId); }
  else { where += " AND p.created_at > ?"; params.push(now - s.maxAgeHours * 3600_000); }

  const rows = db.prepare(`
    SELECT p.*, a.handle, a.display_name, a.avatar_url, a.followers AS acc_followers, a.priority, a.affinity, a.platform AS acc_platform,
           l.post_id IS NOT NULL AS liked, b.post_id IS NOT NULL AS saved, sn.dwell_ms, sn.opened, sn.first_ts AS seen_ts
    FROM posts p JOIN accounts a ON a.id = p.account_id
    LEFT JOIN hidden h ON h.post_id = p.id
    LEFT JOIN likes l ON l.post_id = p.id
    LEFT JOIN bookmarks b ON b.post_id = p.id
    LEFT JOIN seen sn ON sn.post_id = p.id
    WHERE ${where} ORDER BY p.created_at DESC LIMIT 3000`).all(...params);

  // ---- pre-scoring filters (muted words, suppressed content); account feeds show everything not hidden
  const muted = (s.filter.mutedWords || []).map((w) => w.trim().toLowerCase()).filter(Boolean);
  const candidates = opts.accountId ? rows : rows.filter((p) => {
    if ((p.filter_score ?? 0) >= th.hide) return false;
    const t = p.text.toLowerCase();
    return !muted.some((w) => t.includes(w));
  });

  // ---- per-account engagement baselines
  const byAccount = new Map();
  for (const p of rows) {
    const r = engagementRaw(p, p.author_followers || p.acc_followers);
    if (r == null) continue;
    if (!byAccount.has(p.account_id)) byAccount.set(p.account_id, []);
    byAccount.get(p.account_id).push(r);
  }
  const globalBase = median([...byAccount.values()].flat()) ?? 0.002;
  const tokAff = loadTokenAffinity();
  const mediaPref = getKV("media_pref", {}) || {};

  const scored = candidates.map((p) => {
    const ageH = (now - p.created_at) / 3600_000;
    const recency = Math.exp(-Math.LN2 * Math.max(0, ageH) / s.recencyHalfLifeHours);
    const raw = engagementRaw(p, p.author_followers || p.acc_followers);
    const base = (byAccount.get(p.account_id)?.length >= 3 ? median(byAccount.get(p.account_id)) : globalBase) || globalBase;
    const engagement = raw == null ? 0.4 : sigmoid(1.2 * Math.log2((raw + 1e-7) / (base + 1e-7)));
    const toks = json(p.tokens, []);
    const tokScore = toks.length ? toks.reduce((a, t) => a + (tokAff.get(t) || 0), 0) / Math.sqrt(toks.length) : 0;
    const media = json(p.media, []);
    const kind = media.some((m) => m.type === "video") ? "video" : media.length ? "image" : "text";
    const relevance = sigmoid(0.9 * p.affinity + 1.2 * tokScore + (mediaPref[kind] || 0));
    const importance = p.importance ?? 0;
    const preferred = p.priority / 2;
    const f = { relevance, recency, importance, engagement, preferred };
    let score = 0;
    for (const k of Object.keys(f)) score += (W[k] / wSum) * f[k];

    // multipliers / boosts
    const fs = p.filter_score ?? 0;
    if (!opts.accountId && fs >= th.demote) score *= 0.5;
    if (importance >= 0.7 && ageH < 3) score += s.breakingBoost * (1 - ageH / 3);
    const seen = (p.dwell_ms || 0) >= 1200 || p.opened;
    if (seen && !opts.accountId) score *= s.seenPenalty;
    return { p, f, score, seen, kind, media };
  });

  if (opts.accountId) {
    scored.sort((a, b) => b.p.created_at - a.p.created_at);
    return scored;
  }

  // ---- a story read via any source counts as read: don't resurface it through a duplicate
  const seenClusters = new Set(scored.filter((x) => x.seen && x.p.cluster_id).map((x) => x.p.cluster_id));
  for (const it of scored) {
    if (!it.seen && it.p.cluster_id && seenClusters.has(it.p.cluster_id)) { it.seen = true; it.score *= s.seenPenalty; }
  }

  // ---- duplicate news: keep the best post per story, credit the others
  scored.sort((a, b) => b.score - a.score);
  const clusterBest = new Map();
  const out = [];
  for (const it of scored) {
    const c = it.p.cluster_id;
    if (c && s.filter.categories.duplicate_news !== false) {
      const best = clusterBest.get(c);
      if (best) {
        if (best.p.account_id !== it.p.account_id && !best.alsoBy.some((x) => x.handle === it.p.handle)) {
          best.alsoBy.push({ handle: it.p.handle, name: it.p.display_name, avatar: it.p.avatar_url, platform: it.p.platform, url: it.p.url });
        }
        continue;
      }
      it.alsoBy = [];
      clusterBest.set(c, it);
    }
    out.push(it);
  }

  // ---- author diversity (X's AuthorDiversityScorer): k-th post of an author × decay^k, floored
  const { decay, floor } = s.authorDiversity;
  const seenCount = new Map();
  for (const it of out) {
    const k = seenCount.get(it.p.account_id) || 0;
    it.final = it.score * Math.max(floor, decay ** k);
    seenCount.set(it.p.account_id, k + 1);
  }
  out.sort((a, b) => b.final - a.final);
  // Unseen first, Instagram-style "you're all caught up" boundary.
  const unseen = out.filter((x) => !x.seen), seen = out.filter((x) => x.seen);
  return [...unseen, ...seen];
}

const proxied = (u) => (u && needsProxy(u) ? `/m?u=${encodeURIComponent(u)}` : u);

/** Shapes a ranked item for the client. */
export function present(it) {
  const p = it.p;
  const quote = json(p.quote, null);
  return {
    id: p.id, platform: p.platform, url: p.url, text: p.text, createdAt: p.created_at,
    media: (it.media || json(p.media, [])).map((m) => ({ ...m, url: proxied(m.url), preview: proxied(m.preview) })),
    quote: quote ? { ...quote, avatar: proxied(quote.avatar), media: (quote.media || []).map((m) => ({ ...m, url: proxied(m.url), preview: proxied(m.preview) })) } : null,
    likes: p.likes, reposts: p.reposts, replies: p.replies, views: p.views,
    liked: !!p.liked, saved: !!p.saved, seen: !!it.seen,
    account: { id: p.account_id, handle: p.handle, name: p.display_name || p.handle, avatar: proxied(p.avatar_url), priority: p.priority },
    breaking: (p.importance ?? 0) >= 0.7 && Date.now() - p.created_at < 3 * 3600_000,
    alsoBy: (it.alsoBy || []).map((a) => ({ ...a, avatar: proxied(a.avatar) })),
    filter: { label: p.filter_label, score: p.filter_score },
    sample: !!p.is_sample,
    why: {
      score: Number((it.final ?? it.score).toFixed(3)),
      ...Object.fromEntries(Object.entries(it.f).map(([k, v]) => [k, Number(v.toFixed(2))])),
      filter: p.filter_label, reasons: json(p.filter_reasons, []), ai: json(p.llm, null)?.category || null,
    },
  };
}

// ---- snapshot cache so paging is stable while the user scrolls
const snapshots = new Map();
export function feedPage(cursor, limit = 12) {
  let id, offset = 0;
  if (cursor) [id, offset] = [cursor.split(":")[0], Number(cursor.split(":")[1]) || 0];
  let snap = id && snapshots.get(id);
  if (!snap) {
    id = Math.random().toString(36).slice(2, 10);
    snap = { items: rankFeed(), at: Date.now() };
    snapshots.set(id, snap);
    for (const [k, v] of snapshots) if (Date.now() - v.at > 30 * 60_000) snapshots.delete(k);
    offset = 0;
  }
  const slice = snap.items.slice(offset, offset + limit);
  const firstSeenIndex = snap.items.findIndex((x) => x.seen);
  return {
    items: slice.map((x) => present(x)),
    next: offset + limit < snap.items.length ? `${id}:${offset + limit}` : null,
    caughtUpAt: firstSeenIndex >= offset && firstSeenIndex < offset + limit ? firstSeenIndex - offset : -1,
    total: snap.items.length,
  };
}
