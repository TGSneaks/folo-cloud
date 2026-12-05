// Keeps the cloud fetcher's follow list in step with this PC (see cloud/README.md). Every 30 minutes, if
// the accounts, priorities or learned affinities changed, it updates the FOLO_ACCOUNTS secret of the
// GitHub repository named in data/cloud.json, using the GitHub CLI's existing login.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DATA_DIR, db, getKV, setKV } from "./db.js";

const CONFIG = resolve(DATA_DIR, "cloud.json");
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), "[cloud]", ...a);

export function cloudConfig() {
  try { return existsSync(CONFIG) ? JSON.parse(readFileSync(CONFIG, "utf8")) : null; } catch { return null; }
}

export function exportAccounts() {
  return db.prepare("SELECT platform, handle, priority, ROUND(affinity, 3) affinity, muted FROM accounts WHERE is_sample = 0 ORDER BY id")
    .all().map((r) => ({ ...r }));
}

function setSecret(repo, name, value) {
  return new Promise((ok, fail) => {
    const p = spawn("gh", ["secret", "set", name, "--repo", repo], { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    p.on("error", fail);
    p.on("exit", (code) => (code === 0 ? ok() : fail(new Error(err.trim() || `gh exited ${code}`))));
    p.stdin.end(value);
  });
}

export async function syncCloud() {
  const cfg = cloudConfig();
  if (!cfg?.repo) return { skipped: true };
  const body = JSON.stringify(exportAccounts());
  const hash = createHash("sha256").update(body).digest("hex");
  if (getKV("cloud_accounts_hash") === hash) return { unchanged: true };
  await setSecret(cfg.repo, "FOLO_ACCOUNTS", body);
  setKV("cloud_accounts_hash", hash);
  log("follow list sent to the cloud fetcher");
  return { updated: true };
}

export function startCloudSync() {
  if (!cloudConfig()) return;
  const run = () => syncCloud().catch((e) => log("sync failed:", e.message));
  setTimeout(run, 60_000);
  setInterval(run, 30 * 60_000);
}
