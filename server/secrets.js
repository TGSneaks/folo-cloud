// Credentials live only in data/secrets.json on this PC (git-ignored), never in the database
// that the API exposes, and are never sent to any browser.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { DATA_DIR } from "./db.js";

const FILE = resolve(DATA_DIR, "secrets.json");

export function getSecrets() {
  if (!existsSync(FILE)) return {};
  try { return JSON.parse(readFileSync(FILE, "utf8")); } catch { return {}; }
}
export function setSecrets(patch) {
  const next = { ...getSecrets(), ...patch };
  writeFileSync(FILE, JSON.stringify(next, null, 2), { mode: 0o600 });
  return next;
}
/** What the UI may know: which secrets are set, never their values. */
export function secretStatus() {
  const s = getSecrets();
  return {
    passwordSet: !!s.passwordHash,
    instagramGraph: !!(s.igGraphToken && s.igGraphUserId),
    instagramSession: !!s.instaloaderUser,
  };
}
