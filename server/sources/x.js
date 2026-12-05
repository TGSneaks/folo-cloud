// X / Twitter via FxEmbed (free, no login, no API key) — the same sources the existing Telegram
// news watcher relies on (fxtwitter.com and fixupx.com RSS, plus api.fxtwitter.com).
// Order: profile timeline API (richest) -> RSS on either host -> single-post API to hydrate new posts.
import { parseFeed } from "./feedparse.js";

const API = "https://api.fxtwitter.com";
const FEED_HOSTS = ["fxtwitter.com", "fixupx.com"];
const HEADERS = { "user-agent": "folo-personal/0.1 (private self-hosted feed reader)" };
const POST_URL = /^https:\/\/(?:x|twitter)\.com\/([A-Za-z0-9_]+)\/status\/(\d+)/;
export const HANDLE = /^[A-Za-z0-9_]{1,15}$/;

async function getJSON(url) {
  const r = await (globalThis.__foloFetch || fetch)(url, { headers: HEADERS, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

const large = (u) => (u || "").replace(/name=orig\b/, "name=large");

/** Normalises FxEmbed media into our {type,url,preview,width,height,duration} shape. */
export function mediaFromApi(media) {
  const all = media?.all || [...(media?.photos || []), ...(media?.videos || [])];
  return all.map((m) => {
    if (m.type === "photo") return { type: "image", url: large(m.url), width: m.width, height: m.height };
    const mp4s = (m.formats || m.variants || []).filter((f) => f.container === "mp4" && f.url);
    // Prefer <= 1280px wide for fast mobile loading; fall back to the default url.
    const pick = mp4s.filter((f) => (f.bitrate || 0) <= 2_500_000).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
    return {
      type: m.type === "gif" ? "gif" : "video",
      url: pick?.url || m.url,
      preview: m.thumbnail_url || null,
      width: m.width, height: m.height, duration: m.duration || null,
    };
  });
}

function fromApiTweet(t, handle) {
  const m = POST_URL.exec(t.url || "");
  const author = t.author?.screen_name || m?.[1];
  const quote = t.quote ? {
    url: t.quote.url, name: t.quote.author?.name, handle: t.quote.author?.screen_name,
    avatar: t.quote.author?.avatar_url, text: t.quote.text || "", media: mediaFromApi(t.quote.media).slice(0, 4),
  } : null;
  return {
    nativeId: String(t.id),
    url: t.url ? t.url.replace("twitter.com", "x.com") : `https://x.com/${handle}/status/${t.id}`,
    text: (t.text || "").trim(),
    createdAt: (Number(t.created_timestamp) || Date.parse(t.created_at) / 1000) * 1000,
    media: mediaFromApi(t.media),
    quote,
    likes: t.likes ?? null, reposts: t.reposts ?? t.retweets ?? null, replies: t.replies ?? null, views: t.views ?? null,
    authorFollowers: t.author?.followers ?? null,
    isRepost: !!t.reposted_by || (author && author.toLowerCase() !== handle.toLowerCase()),
    isReply: !!t.replying_to && String(t.replying_to).toLowerCase() !== handle.toLowerCase(),
    profile: t.author ? {
      displayName: t.author.name, avatarUrl: (t.author.avatar_url || "").replace("_200x200", "_400x400"),
      followers: t.author.followers, bio: t.author.description,
    } : null,
  };
}

async function viaTimelineApi(handle, count) {
  const body = await getJSON(`${API}/2/profile/${handle}/statuses?count=${count}&with_replies=0`);
  if (body.code !== 200 || !Array.isArray(body.results)) throw new Error(`API code ${body.code}`);
  const posts = body.results.filter((r) => r.type === "status" || r.id).map((t) => fromApiTweet(t, handle));
  if (!posts.length) throw new Error("API returned no posts");
  return posts;
}

async function viaRss(host, handle, count) {
  // FxEmbed answers 404 for some requests without with_replies, and fails intermittently per request.
  const r = await (globalThis.__foloFetch || fetch)(`https://${host}/${handle}/feed.xml?count=${count}&with_replies=0`, { headers: HEADERS, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const { channel, items } = parseFeed(await r.text());
  const posts = [];
  for (const it of items) {
    const m = POST_URL.exec(it.link);
    if (!m || !Number.isFinite(it.date)) continue;
    posts.push({
      nativeId: m[2], url: it.link, text: it.text || it.title, createdAt: it.date,
      media: it.media.map((x) => ({ ...x, url: large(x.url) })), quote: null,
      likes: null, reposts: null, replies: null, views: null, authorFollowers: null,
      isRepost: m[1].toLowerCase() !== handle.toLowerCase(), isReply: false, needsHydration: true,
    });
  }
  if (!posts.length) throw new Error("feed contained no usable posts");
  const nameMatch = /^(.*?)\s*\(@/.exec(channel.title || "");
  return { posts, profile: { displayName: nameMatch?.[1] || null, avatarUrl: channel.image?.replace("_200x200", "_400x400") || null } };
}

export async function hydrate(handle, id) {
  const body = await getJSON(`${API}/${handle}/status/${id}`);
  if (!body.tweet) throw new Error("no tweet");
  return fromApiTweet(body.tweet, handle);
}

export async function lookupProfile(handle) {
  if (!HANDLE.test(handle)) throw new Error("Not a valid X handle");
  for (const url of [`${API}/2/profile/${handle}`, `${API}/${handle}`]) {
    try {
      const u = (await getJSON(url)).user;
      if (u?.screen_name) return {
        handle: u.screen_name, displayName: u.name, avatarUrl: (u.avatar_url || "").replace("_normal.", "_400x400.").replace("_200x200", "_400x400"),
        followers: u.followers, bio: u.description,
      };
    } catch { /* try the next form */ }
  }
  // Fall back to the RSS feed, which also proves the account exists.
  for (const host of FEED_HOSTS) {
    try { const { profile } = await viaRss(host, handle, 5); return { handle, ...profile }; } catch { /* next */ }
  }
  throw new Error(`Couldn't find @${handle} on X (the free sources may be temporarily down)`);
}

/**
 * Fetches recent posts for one account.
 * ctx.known: Set of native ids already stored; ctx.refresh: ids whose metrics should be refreshed.
 */
export async function fetchAccount(account, ctx) {
  const handle = account.handle;
  const state = ctx.state || {};
  const order = ["api", ...FEED_HOSTS];
  if (state.preferred && order.includes(state.preferred)) order.unshift(...order.splice(order.indexOf(state.preferred), 1));
  const errors = [];
  let posts = null, profile = null, used = null;
  // FxEmbed fails at random per request (404/500 for a URL that works seconds later), so a failed
  // pass over all sources gets one more pass after a short pause, with a slightly different count.
  for (const [round, count] of [[0, 20], [1, 19]]) {
    if (round) await new Promise((r) => setTimeout(r, 1500 + Math.random() * 1500));
    for (const src of order) {
      try {
        if (src === "api") { posts = await viaTimelineApi(handle, count); profile = posts.find((p) => p.profile && !p.isRepost)?.profile; }
        else ({ posts, profile } = await viaRss(src, handle, count));
        used = src;
        break;
      } catch (e) { errors.push(`${src}: ${e.message}`); }
    }
    if (posts) break;
  }
  if (!posts) throw new Error(errors.join("; "));

  posts = posts.filter((p) => !p.isRepost && !p.isReply);
  // Hydrate a few new RSS posts (metrics, full galleries, quotes) and refresh metrics of recent ones.
  const toHydrate = posts.filter((p) => p.needsHydration && !ctx.known.has(p.nativeId)).slice(0, 6).map((p) => p.nativeId);
  for (const id of [...toHydrate, ...(ctx.refresh || []).slice(0, 3)]) {
    try {
      const full = await hydrate(handle, id);
      const i = posts.findIndex((p) => p.nativeId === id);
      if (i >= 0) posts[i] = full; else posts.push(full);
      if (full.profile) profile = { ...profile, ...full.profile };
    } catch { /* keep the RSS version */ }
  }
  return { posts: posts.filter((p) => !p.isRepost && !p.isReply), profile, state: { preferred: used } };
}
