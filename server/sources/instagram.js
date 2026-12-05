// Instagram. Three free options, chosen in Settings (default: public):
//
//  public       No login at all: reads public profiles (regular and professional) the way a logged-out
//               visitor would, through instaloader. No account at risk; Instagram limits logged-out
//               reads per IP, so fetches run one at a time, spaced out, with a pause on "please wait".
//  graph        Official Instagram Graph API "Business Discovery". Free, reliable, within Meta's rules.
//               Needs your own Instagram professional (creator/business) account + a Meta developer app
//               token. Reads public creator/business accounts (most public figures, brands and media).
//  instaloader  The tool your existing notifier was built around. Uses a logged-in session file of a
//               spare account. Works for any public account, but automated access is against Instagram's
//               terms and the spare account can be challenged or blocked. Polled slowly.
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { APP_DIR } from "../db.js";
import { getSecrets } from "../secrets.js";
import { getSettings } from "../settings.js";

export const HANDLE = /^[A-Za-z0-9._]{1,30}$/;

// ------------------------------------------------------------------ official Graph API
const FIELDS = "followers_count,media_count,name,username,profile_picture_url,biography," +
  "media.limit(15){id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count," +
  "children{media_type,media_url,thumbnail_url}}";

async function graphDiscovery(username) {
  const { igGraphToken, igGraphUserId } = getSecrets();
  if (!igGraphToken || !igGraphUserId) throw new Error("Instagram Graph API token is not set up");
  const v = getSettings().instagram.graphVersion;
  const url = `https://graph.facebook.com/${v}/${igGraphUserId}?fields=business_discovery.username(${username}){${FIELDS}}`;
  const r = await fetch(url, { headers: { authorization: `Bearer ${igGraphToken}` }, signal: AbortSignal.timeout(25_000) });
  const body = await r.json().catch(() => ({}));
  if (!r.ok || body.error) throw new Error(body.error?.message || `HTTP ${r.status}`);
  return body.business_discovery;
}

function graphMedia(m) {
  const one = (x) => x.media_type === "VIDEO"
    ? { type: "video", url: x.media_url, preview: x.thumbnail_url || null }
    : { type: "image", url: x.media_url };
  if (m.media_type === "CAROUSEL_ALBUM" && m.children?.data?.length) return m.children.data.map(one);
  return m.media_url ? [one(m)] : [];
}

// ------------------------------------------------------------------ instaloader bridge
function runInstaloader(username, { anonymous = false, maxPosts = 12 } = {}) {
  const { instaloaderUser, instaloaderSessionFile } = getSecrets();
  if (!anonymous && !instaloaderUser) throw new Error("No instaloader session configured");
  const py = process.env.FOLO_PYTHON || "python";
  const args = anonymous ? [username, "", "", String(maxPosts)] : [username, instaloaderUser, instaloaderSessionFile || "", String(maxPosts)];
  return new Promise((ok, fail) => {
    const p = spawn(py, ["-I", resolve(APP_DIR, "scripts", "ig_fetch.py"), ...args],
      { windowsHide: true, timeout: 120_000 });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => {
      if (code !== 0) {
        const e = new Error((err.trim().split("\n").pop() || `exit ${code}`).slice(0, 300));
        // Instagram's "slow down" answers to logged-out readers; the ingest loop pauses all Instagram on these.
        e.rateLimited = /\b(?:401|429)\b|please wait|rate.?limit|too many/i.test(err);
        return fail(e);
      }
      try { ok(JSON.parse(out)); } catch { fail(new Error("instaloader returned bad JSON")); }
    });
    p.on("error", fail);
  });
}

// ------------------------------------------------------------------ adapter
export async function lookupProfile(username) {
  if (!HANDLE.test(username)) throw new Error("Not a valid Instagram username");
  const mode = getSettings().instagram.mode;
  if (mode === "graph") {
    const d = await graphDiscovery(username);
    return { handle: d.username, displayName: d.name || d.username, avatarUrl: d.profile_picture_url, followers: d.followers_count, bio: d.biography };
  }
  if (mode === "instaloader" || mode === "public") {
    const d = await runInstaloader(username, { anonymous: mode === "public", maxPosts: 0 });
    return { handle: d.profile.username, displayName: d.profile.full_name || d.profile.username, avatarUrl: d.profile.avatar, followers: d.profile.followers, bio: d.profile.bio };
  }
  // Instagram not connected yet: still allow following, posts arrive once a source is set up.
  return { handle: username, displayName: username, avatarUrl: null, followers: null, bio: null, pending: true };
}

export async function fetchAccount(account) {
  const mode = getSettings().instagram.mode;
  if (mode === "graph") {
    const d = await graphDiscovery(account.handle);
    return {
      profile: { displayName: d.name || d.username, avatarUrl: d.profile_picture_url, followers: d.followers_count, bio: d.biography },
      posts: (d.media?.data || []).map((m) => ({
        nativeId: m.id, url: m.permalink, text: m.caption || "", createdAt: Date.parse(m.timestamp),
        media: graphMedia(m), quote: null, likes: m.like_count ?? null, replies: m.comments_count ?? null,
        reposts: null, views: null, authorFollowers: d.followers_count,
      })),
    };
  }
  if (mode === "instaloader" || mode === "public") {
    // Logged out, Instagram serves only the newest dozen posts and throttles quickly, so ask for fewer.
    const d = await runInstaloader(account.handle, { anonymous: mode === "public", maxPosts: mode === "public" ? 8 : 12 });
    return {
      profile: { displayName: d.profile.full_name || d.profile.username, avatarUrl: d.profile.avatar, followers: d.profile.followers, bio: d.profile.bio },
      posts: d.posts.map((p) => ({ ...p, authorFollowers: d.profile.followers })),
    };
  }
  throw new Error("Instagram source is off (choose one in Settings)");
}
