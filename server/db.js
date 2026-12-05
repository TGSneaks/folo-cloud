// SQLite storage using Node's built-in driver (no native build step, no external service).
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DATA_DIR = resolve(process.env.FOLO_DATA_DIR || resolve(APP_DIR, "data"));
mkdirSync(DATA_DIR, { recursive: true });

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS accounts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  platform      TEXT NOT NULL,             -- 'x' | 'instagram' | 'rss'
  handle        TEXT NOT NULL,             -- username, or feed URL for rss
  handle_key    TEXT NOT NULL,             -- lower-cased handle, for uniqueness
  display_name  TEXT,
  avatar_url    TEXT,
  bio           TEXT,
  followers     INTEGER,
  priority      INTEGER NOT NULL DEFAULT 0, -- 0 normal, 1 preferred, 2 favourite
  muted         INTEGER NOT NULL DEFAULT 0,
  affinity      REAL NOT NULL DEFAULT 0,    -- learned from behaviour
  added_at      INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  last_fetch_at INTEGER,
  last_ok_at    INTEGER,
  last_error    TEXT,
  fail_count    INTEGER NOT NULL DEFAULT 0,
  next_fetch_at INTEGER NOT NULL DEFAULT 0,
  source_state  TEXT,                       -- JSON, adapter-specific (e.g. preferred host)
  is_sample     INTEGER NOT NULL DEFAULT 0,
  UNIQUE (platform, handle_key)
);

CREATE TABLE IF NOT EXISTS posts (
  id            TEXT PRIMARY KEY,           -- '<platform>:<native id>'
  account_id    INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  platform      TEXT NOT NULL,
  url           TEXT,
  text          TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL,           -- ms epoch, original publication time
  fetched_at    INTEGER NOT NULL,
  media         TEXT NOT NULL DEFAULT '[]', -- JSON [{type,url,preview,width,height,duration}]
  quote         TEXT,                       -- JSON of a quoted post, if any
  likes         INTEGER, reposts INTEGER, replies INTEGER, views INTEGER,
  author_followers INTEGER,
  is_sample     INTEGER NOT NULL DEFAULT 0,
  -- content understanding
  filter_score  REAL,                       -- probability the post is unwanted, 0..1
  filter_label  TEXT,                       -- e.g. 'engagement_bait', 'ok'
  filter_reasons TEXT,                      -- JSON array of short strings
  features      TEXT,                       -- JSON feature vector used by the learned filter
  importance    REAL,                       -- news importance, 0..1
  llm           TEXT,                       -- JSON from local model, if classified
  image_hash    TEXT,                       -- perceptual hash of first image
  cluster_id    TEXT,                       -- duplicate-news cluster (id of representative)
  tokens        TEXT                        -- JSON array of salient tokens
);
CREATE INDEX IF NOT EXISTS posts_created ON posts(created_at DESC);
CREATE INDEX IF NOT EXISTS posts_account ON posts(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS posts_cluster ON posts(cluster_id);

CREATE TABLE IF NOT EXISTS likes      (post_id TEXT PRIMARY KEY, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bookmarks  (post_id TEXT PRIMARY KEY, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS hidden     (post_id TEXT PRIMARY KEY, ts INTEGER NOT NULL, reason TEXT);
CREATE TABLE IF NOT EXISTS seen (
  post_id   TEXT PRIMARY KEY,
  first_ts  INTEGER NOT NULL,
  last_ts   INTEGER NOT NULL,
  dwell_ms  INTEGER NOT NULL DEFAULT 0,
  opened    INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS events (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id TEXT UNIQUE,                    -- idempotency key from the device's offline queue
  post_id   TEXT, account_id INTEGER,
  type      TEXT NOT NULL, value REAL, ts INTEGER NOT NULL, device TEXT
);
CREATE INDEX IF NOT EXISTS events_ts ON events(ts);

CREATE TABLE IF NOT EXISTS token_affinity (token TEXT PRIMARY KEY, w REAL NOT NULL, n INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, device TEXT, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, user_agent TEXT
);
`;

export const db = new DatabaseSync(resolve(DATA_DIR, "folo.db"));
db.exec(SCHEMA);

const kvGet = db.prepare("SELECT value FROM kv WHERE key = ?");
const kvSet = db.prepare(
  "INSERT INTO kv(key, value, updated_at) VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
);

export function getKV(key, fallback = null) {
  const row = kvGet.get(key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return fallback; }
}
export function setKV(key, value) {
  kvSet.run(key, JSON.stringify(value), Date.now());
}

/** Bumped on every user-visible state change so other devices know to refresh. */
export function bumpVersion() {
  const v = (getKV("state_version", 0) || 0) + 1;
  setKV("state_version", v);
  return v;
}

export function tx(fn) {
  db.exec("BEGIN");
  try { const r = fn(); db.exec("COMMIT"); return r; }
  catch (e) { db.exec("ROLLBACK"); throw e; }
}

export const json = (s, fallback) => { if (s == null) return fallback; try { return JSON.parse(s); } catch { return fallback; } };
