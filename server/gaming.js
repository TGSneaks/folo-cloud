// Detects when the PC is being used for gaming, so local AI work steps aside.
// Two signals, checked every 30 s:
//  1. a process running from a game install folder (Steam library, Epic, Riot, Xbox, D:\Games, ...),
//     ignoring launchers, overlays and Wallpaper Engine, which run all the time;
//  2. the GPU busy (>= 70%) on two checks in a row while Folo's own AI is idle, which catches games
//     installed anywhere else (and any other heavy GPU work, which is also a good time to wait).
// Fetching posts never pauses; only AI labelling does, and it catches up afterwards.
import { execFile } from "node:child_process";
import { getSettings } from "./settings.js";

const GAME_DIRS = [
  /\\steamapps\\common\\/i, /\\Epic Games\\/i, /\\Riot Games\\/i, /\\XboxGames\\/i, /\\Ubisoft Game Launcher\\games\\/i,
  /\\EA Games\\/i, /\\GOG Galaxy\\Games\\/i, /^[A-Z]:\\Games\\/i,
];
const NOT_GAMES = /\\wallpaper_engine\\|\\Steamworks Shared\\|\\Steam Controller Configs\\|\\Launcher\\|Epic Online Services|EpicWebHelper|\\Riot Client\\|CrashReport|CrashHandler|UnrealCEFSubProcess|redist/i;

const run = (cmd, args) => new Promise((ok) =>
  execFile(cmd, args, { windowsHide: true, timeout: 15_000, maxBuffer: 4 << 20 }, (err, out) => ok(err ? "" : String(out))));

async function gameProcess(extra) {
  if (process.platform !== "win32") return null;
  const out = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "Get-CimInstance Win32_Process | ForEach-Object { $_.ExecutablePath }"]);
  const extraNames = extra.map((n) => n.toLowerCase().replace(/\.exe$/, ""));
  for (const path of out.split(/\r?\n/)) {
    const p = path.trim();
    if (!p) continue;
    const exe = p.split("\\").pop().toLowerCase().replace(/\.exe$/, "");
    if (extraNames.includes(exe)) return exe;
    if (GAME_DIRS.some((re) => re.test(p)) && !NOT_GAMES.test(p)) return exe;
  }
  return null;
}

async function gpuUtil() {
  const out = await run("nvidia-smi", ["--query-gpu=utilization.gpu", "--format=csv,noheader,nounits"]);
  const n = parseInt(out, 10);
  return Number.isFinite(n) ? n : null;
}

let state = { gaming: false, reason: null, since: null, checkedAt: 0 };
let busyStreak = 0;
let aiActiveUntil = 0;
const listeners = new Set();

/** Folo's own inference also loads the GPU; mark it so it isn't mistaken for a game. */
export const noteAIActivity = () => { aiActiveUntil = Date.now() + 20_000; };
export const gamingState = () => state;
export const onGamingChange = (fn) => listeners.add(fn);

export async function checkGaming() {
  const s = getSettings().ai;
  let reason = null;
  if (s.pauseWhileGaming !== false) {
    const game = await gameProcess(s.gamingProcesses || []);
    if (game) reason = `game: ${game}`;
    else {
      const util = await gpuUtil();
      busyStreak = util !== null && util >= 70 && Date.now() > aiActiveUntil ? busyStreak + 1 : 0;
      if (busyStreak >= 2) reason = `GPU busy (${util}%)`;
    }
  }
  const gaming = !!reason;
  const changed = gaming !== state.gaming;
  state = { gaming, reason, since: changed ? Date.now() : state.since, checkedAt: Date.now() };
  if (changed) for (const fn of listeners) { try { fn(state); } catch { /* ignore */ } }
  return state;
}

let timer = null;
export function startGamingWatch() {
  if (timer || process.platform !== "win32") return;
  checkGaming();
  timer = setInterval(() => checkGaming().catch(() => {}), 30_000);
}
