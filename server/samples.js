// Sample posts for the prototype: every layout (text, single image, carousel, video) and every
// filter case (TikTok repost, bait, brainrot, spam, repeated meme, duplicate news). Media is
// generated locally, so nothing is downloaded.
import sharp from "sharp";
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { APP_DIR, db, bumpVersion } from "./db.js";
import { analyzePost } from "./analyze.js";

export const SAMPLE_DIR = resolve(APP_DIR, "web", "public", "samples");

const IMAGES = {
  starfall: [1600, 900, "#1b2a6b", "#e8590c", "STARFALL II", "March 14, 2027"],
  patch1: [1080, 1080, "#0b7285", "#63e6be", "PATCH 4.2", "New map: Harbor"],
  patch2: [1080, 1080, "#5f3dc4", "#da77f2", "BALANCE", "Weapon changes"],
  patch3: [1080, 1080, "#2b8a3e", "#c0eb75", "120 FPS", "Console mode"],
  bait: [1080, 1080, "#f08c00", "#ffe066", "REMEMBER THIS?", ""],
  meme: [1080, 1080, "#212529", "#868e96", "WHEN THE", "build finally compiles"],
  studio1: [1080, 1350, "#343a40", "#f8f9fa", "STUDIO", "1 / 4"],
  studio2: [1080, 1350, "#495057", "#dee2e6", "SET", "2 / 4"],
  studio3: [1080, 1350, "#212529", "#adb5bd", "LIGHTS", "3 / 4"],
  studio4: [1080, 1350, "#1c7ed6", "#a5d8ff", "CAMERA", "4 / 4"],
  sunrise: [1080, 1350, "#ff922b", "#5c7cfa", "", ""],
  webb: [1080, 1080, "#0b0d17", "#7048e8", "DEEP FIELD", ""],
  vertposter: [720, 1280, "#e64980", "#20c997", "", ""],
  trailerposter: [1280, 720, "#000000", "#1971c2", "GAMEPLAY", "Official trailer"],
};

async function makeImage(name, [w, h, a, b, title, sub]) {
  const file = resolve(SAMPLE_DIR, `${name}.jpg`);
  if (existsSync(file)) return;
  const fs = Math.round(Math.min(w, h) / 9);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs>
    <rect width="100%" height="100%" fill="url(#g)"/>
    <circle cx="${w * 0.78}" cy="${h * 0.28}" r="${Math.min(w, h) * 0.22}" fill="#ffffff" opacity="0.08"/>
    <circle cx="${w * 0.2}" cy="${h * 0.8}" r="${Math.min(w, h) * 0.3}" fill="#000000" opacity="0.08"/>
    <text x="50%" y="${title && sub ? "47%" : "52%"}" text-anchor="middle" font-family="Segoe UI, Arial" font-weight="800" font-size="${fs}" fill="#fff">${title}</text>
    <text x="50%" y="60%" text-anchor="middle" font-family="Segoe UI, Arial" font-weight="500" font-size="${Math.round(fs * 0.42)}" fill="#fff" opacity="0.85">${sub}</text>
    <text x="${w - 24}" y="${h - 24}" text-anchor="end" font-family="Segoe UI, Arial" font-size="${Math.round(fs * 0.25)}" fill="#fff" opacity="0.6">sample</text>
  </svg>`;
  await sharp(Buffer.from(svg)).jpeg({ quality: 82 }).toFile(file);
}

function makeVideo(name, w, h) {
  const file = resolve(SAMPLE_DIR, `${name}.mp4`);
  if (existsSync(file)) return true;
  try {
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `testsrc2=size=${w}x${h}:rate=30:duration=6`, "-f", "lavfi", "-i",
      "sine=frequency=440:duration=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast", "-crf", "30", "-c:a", "aac",
      "-movflags", "+faststart", "-shortest", file], { stdio: "ignore", timeout: 60_000 });
    return true;
  } catch { return false; }
}

const S = (n) => `/samples/${n}.jpg`;
const H = 3600_000;

const ACCOUNTS = [
  ["x", "gamewire", "GameWire", 1_850_000, 2],
  ["x", "insidergames", "Insider Games", 640_000, 0],
  ["x", "pcleaks", "PC Leaks", 310_000, 1],
  ["x", "devdiary", "Harbor Studio", 95_000, 0],
  ["x", "clipfarm", "Clip Farm", 2_200_000, 0],
  ["x", "baitcentral", "Gaming Memories", 900_000, 0],
  ["x", "ai_lab", "Open AI Lab", 420_000, 1],
  ["x", "hoopsinsider", "Hoops Insider", 3_100_000, 0],
  ["x", "analyst", "Dana Reyes", 48_000, 0],
  ["x", "spamgems", "Crypto Gems 🚀", 12_000, 0],
  ["instagram", "harbor.studio", "Harbor Studio", 120_000, 0],
  ["instagram", "dawnphoto", "Dawn Photography", 34_000, 0],
  ["instagram", "spacepics", "Space Pictures", 5_200_000, 1],
  ["instagram", "reactzone", "React Zone", 1_400_000, 0],
  ["instagram", "memevault", "Meme Vault", 800_000, 0],
];

// [account, ageHours, text, media, likes, reposts, replies]
const POSTS = [
  ["gamewire", 0.6, "BREAKING: Starfall II officially confirmed for March 14, 2027. The studio says a full gameplay trailer drops tomorrow at 10am PT.",
    [{ type: "image", url: S("starfall"), width: 1600, height: 900 }], 21000, 4800, 900],
  ["insidergames", 0.9, "Starfall II release date confirmed by the studio: March 14, 2027, with a gameplay trailer arriving tomorrow.", [], 2100, 300, 120],
  ["pcleaks", 2.5, "RTX 6070 specs (leak): 12GB GDDR7, 192-bit bus, ~250W. Reportedly launching in Q2. Treat as rumor until NVIDIA confirms.", [], 6400, 900, 610],
  ["devdiary", 3.2, "Patch 4.2 notes are live:\n• New map: Harbor\n• Weapon balance pass (SMGs down, DMRs up)\n• 120 FPS mode on current-gen consoles\nFull notes on our site.",
    [{ type: "image", url: S("patch1"), width: 1080, height: 1080 }, { type: "image", url: S("patch2"), width: 1080, height: 1080 }, { type: "image", url: S("patch3"), width: 1080, height: 1080 }], 3900, 610, 240],
  ["clipfarm", 1.1, "bro really thought he could make that jump 😭😭😭 #fyp #viral #foryou",
    [{ type: "video", url: "/samples/vertical.mp4", preview: S("vertposter"), width: 720, height: 1280, duration: 6 }], 88000, 9000, 3000],
  ["baitcentral", 1.6, "Like if you remember this game. RT if you played it. Who else??",
    [{ type: "image", url: S("bait"), width: 1080, height: 1080 }], 15000, 6000, 2400],
  ["ai_lab", 4.5, "We're releasing a new open-weights model today: 8B parameters, 128k context, Apache-2.0. It runs on a single consumer GPU. Benchmarks, weights and a technical report are linked below. https://example.org/report", [], 12000, 3100, 700],
  ["hoopsinsider", 0.4, "Sources: The Rivers and the Comets are finalizing a trade sending All-Star guard Marcus Hale to the Comets for two first-round picks.", [], 41000, 9800, 5200],
  ["analyst", 7, "A thought on live-service games: the studios that last aren't the ones with the biggest launches, but the ones that keep a predictable update cadence and talk honestly about what's broken. Players forgive a slow roadmap far more readily than a silent one.", [], 820, 140, 96],
  ["spamgems", 0.3, "🚀🚀 1000x gem airdrop is LIVE. DM me to claim free crypto before it's gone!! #crypto #airdrop #giveaway #web3 #100x #nft #gem", [], 40, 30, 5],
  ["gamewire", 5, "Starfall servers will be down for scheduled maintenance from 2–4am PT tonight for update 1.8.", [], 3100, 400, 300],
  ["harbor.studio", 2, "Behind the scenes at our new studio. Swipe through for the set, the lights and the camera rig →",
    [1, 2, 3, 4].map((i) => ({ type: "image", url: S(`studio${i}`), width: 1080, height: 1350 })), 5400, null, 210],
  ["dawnphoto", 9, "Sunrise over the bay this morning. Shot handheld at 1/250s, f/5.6.", [{ type: "image", url: S("sunrise"), width: 1080, height: 1350 }], 2900, null, 81],
  ["spacepics", 6, "New image from the telescope: thousands of galaxies in a single deep field, some seen as they were over 13 billion years ago. Each point of light is a galaxy, not a star.",
    [{ type: "image", url: S("webb"), width: 1080, height: 1080 }], 410000, null, 3900],
  ["reactzone", 1.4, "my reaction to the new trailer 😂😂😂 wait for it… tag a friend",
    [{ type: "video", url: "/samples/vertical.mp4", preview: S("vertposter"), width: 720, height: 1280, duration: 6 }], 31000, null, 1900],
  ["memevault", 3, "me when the build finally compiles 💀💀", [{ type: "image", url: S("meme"), width: 1080, height: 1080 }], 22000, null, 400],
  ["baitcentral", 2.8, "when the build finally compiles 💀", [{ type: "image", url: S("meme"), width: 1080, height: 1080 }], 9000, 2000, 300],
  ["devdiary", 0.8, "Official gameplay trailer for Harbor: four minutes of new footage, captured on PC. Sound on.",
    [{ type: "video", url: "/samples/trailer.mp4", preview: S("trailerposter"), width: 1280, height: 720, duration: 6 }], 7700, 2100, 380],
  ["gamewire", 30, "Starfall II teaser recap: everything we learned from the 90-second reveal, from the new planets to the returning crew.", [], 5200, 700, 400],
];

export async function seedSamples() {
  mkdirSync(SAMPLE_DIR, { recursive: true });
  for (const [n, spec] of Object.entries(IMAGES)) await makeImage(n, spec);
  makeVideo("vertical", 720, 1280);
  makeVideo("trailer", 1280, 720);
  const now = Date.now();
  const ids = {};
  for (const [platform, handle, name, followers, priority] of ACCOUNTS) {
    db.prepare(`INSERT INTO accounts (platform, handle, handle_key, display_name, avatar_url, followers, priority, added_at, updated_at, is_sample)
      VALUES (?,?,?,?,?,?,?,?,?,1) ON CONFLICT(platform, handle_key) DO NOTHING`)
      .run(platform, handle, handle.toLowerCase(), name, `/samples/avatar-${handle.replace(/\W/g, "")}.jpg`, followers, priority, now, now);
    ids[handle] = db.prepare("SELECT id FROM accounts WHERE platform=? AND handle_key=?").get(platform, handle.toLowerCase()).id;
    const hue = [...handle].reduce((a, c) => a + c.charCodeAt(0), 0) % 360;
    const av = resolve(SAMPLE_DIR, `avatar-${handle.replace(/\W/g, "")}.jpg`);
    if (!existsSync(av)) {
      await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="hsl(${hue},55%,45%)"/>
        <text x="100" y="128" text-anchor="middle" font-family="Segoe UI, Arial" font-weight="700" font-size="84" fill="#fff">${name.replace(/[^A-Za-z]/g, "").slice(0, 1)}</text></svg>`)).jpeg().toFile(av);
    }
  }
  let n = 0;
  for (const [handle, age, text, media, likes, reposts, replies] of POSTS) {
    const acc = ACCOUNTS.find((a) => a[1] === handle);
    const id = `${acc[0]}:sample-${n++}`;
    db.prepare(`INSERT OR IGNORE INTO posts (id, account_id, platform, url, text, created_at, fetched_at, media, likes, reposts, replies, author_followers, is_sample)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1)`).run(id, ids[handle], acc[0], null, text, Math.round(now - age * H), now, JSON.stringify(media), likes, reposts, replies, acc[3]);
  }
  for (const r of db.prepare("SELECT id FROM posts WHERE is_sample=1 ORDER BY created_at").all()) await analyzePost(r.id);
  bumpVersion();
  return { accounts: ACCOUNTS.length, posts: POSTS.length };
}

export function removeSamples() {
  db.exec("DELETE FROM accounts WHERE is_sample = 1; DELETE FROM posts WHERE is_sample = 1;");
  bumpVersion();
}
