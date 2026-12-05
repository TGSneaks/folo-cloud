// Generic RSS/Atom source: any feed URL, including routes from a self-hosted RSSHub instance
// (e.g. http://localhost:1200/...). Lets you follow sources beyond X and Instagram for free.
import { parseFeed } from "./feedparse.js";
import { createHash } from "node:crypto";

async function load(url) {
  const r = await fetch(url, { headers: { "user-agent": "folo-personal/0.1" }, signal: AbortSignal.timeout(25_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return parseFeed(await r.text());
}

export async function lookupProfile(url) {
  if (!/^https?:\/\//i.test(url)) throw new Error("Enter a full feed URL (http… or https…)");
  const { channel, items } = await load(url);
  if (!items.length && !channel.title) throw new Error("That URL is not an RSS or Atom feed");
  return { handle: url, displayName: channel.title || url, avatarUrl: channel.image, followers: null, bio: null };
}

export async function fetchAccount(account) {
  const { channel, items } = await load(account.handle);
  return {
    profile: { displayName: channel.title || null, avatarUrl: channel.image || null },
    posts: items.filter((i) => Number.isFinite(i.date)).map((i) => ({
      nativeId: createHash("sha1").update(i.id || i.link).digest("hex").slice(0, 20),
      url: i.link, text: i.text && i.text.length >= i.title.length ? i.text : [i.title, i.text].filter(Boolean).join("\n\n"),
      createdAt: i.date, media: i.media.slice(0, 10), quote: null,
      likes: null, reposts: null, replies: null, views: null, authorFollowers: null,
    })),
  };
}
