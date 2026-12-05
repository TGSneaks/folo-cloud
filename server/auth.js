// Single-owner authentication: a passphrase (scrypt-hashed) and one long-lived session per device.
import { scryptSync, randomBytes, timingSafeEqual, createHash } from "node:crypto";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { db } from "./db.js";
import { getSecrets, setSecrets } from "./secrets.js";

const COOKIE = "folo_session";
const sha = (s) => createHash("sha256").update(s).digest("hex");

export function hashPassword(pw) {
  const salt = randomBytes(16);
  const key = scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}
export function verifyPassword(pw, stored) {
  const [, saltHex, keyHex] = String(stored || "").split("$");
  if (!saltHex || !keyHex) return false;
  const key = scryptSync(pw, Buffer.from(saltHex, "hex"), 64, { N: 16384, r: 8, p: 1 });
  return timingSafeEqual(key, Buffer.from(keyHex, "hex"));
}

export const isSetUp = () => !!getSecrets().passwordHash;
export function setPassword(pw) {
  if (typeof pw !== "string" || pw.length < 8) throw new Error("Use at least 8 characters");
  setSecrets({ passwordHash: hashPassword(pw) });
}

// Simple in-memory login throttle: 10 attempts per 15 minutes per client address.
const attempts = new Map();
export function throttled(ip) {
  const now = Date.now();
  const list = (attempts.get(ip) || []).filter((t) => now - t < 15 * 60_000);
  attempts.set(ip, list);
  return list.length >= 10;
}
export const noteAttempt = (ip) => attempts.set(ip, [...(attempts.get(ip) || []), Date.now()]);

const isHttps = (c) => c.req.header("x-forwarded-proto") === "https" || new URL(c.req.url).protocol === "https:";

export function startSession(c, device) {
  const token = randomBytes(32).toString("base64url");
  const now = Date.now();
  db.prepare("INSERT INTO sessions (token_hash, device, created_at, last_seen, user_agent) VALUES (?,?,?,?,?)")
    .run(sha(token), String(device || "Device").slice(0, 60), now, now, (c.req.header("user-agent") || "").slice(0, 200));
  setCookie(c, COOKIE, token, { httpOnly: true, sameSite: "Lax", secure: isHttps(c), path: "/", maxAge: 400 * 86400 });
}

export function sessionOf(c) {
  // The Folo iPhone app signs in with a device token (Authorization: Bearer) instead of a cookie.
  const bearer = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") || "")?.[1];
  const token = bearer || getCookie(c, COOKIE);
  if (!token) return null;
  const row = db.prepare("SELECT * FROM sessions WHERE token_hash = ?").get(sha(token));
  if (!row) return null;
  if (Date.now() - row.last_seen > 60_000) db.prepare("UPDATE sessions SET last_seen=? WHERE token_hash=?").run(Date.now(), row.token_hash);
  return row;
}

export function endSession(c) {
  const token = getCookie(c, COOKIE);
  if (token) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha(token));
  deleteCookie(c, COOKIE, { path: "/" });
}

export const requireAuth = async (c, next) => {
  const s = sessionOf(c);
  if (!s) return c.json({ error: "unauthorized" }, 401);
  c.set("session", s);
  await next();
};
