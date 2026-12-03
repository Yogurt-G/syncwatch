import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';
import { config } from './config';

fs.mkdirSync(config.dataDir, { recursive: true });

export const db = new Database(path.join(config.dataDir, 'app.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  nickname      TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token         TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS webdav_configs (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  url           TEXT NOT NULL,
  username      TEXT NOT NULL DEFAULT '',
  password_enc  TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rooms (
  id            TEXT PRIMARY KEY,
  code          TEXT NOT NULL UNIQUE,
  owner_id      TEXT NOT NULL REFERENCES users(id),
  host_user_id  TEXT NOT NULL,
  password_hash TEXT,
  join_policy   TEXT NOT NULL DEFAULT 'open',      -- open | approval
  control_policy TEXT NOT NULL DEFAULT 'host',     -- host | all
  buffer_policy TEXT NOT NULL DEFAULT 'free',      -- free | wait
  created_at    INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS room_members (
  room_id       TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id       TEXT NOT NULL REFERENCES users(id),
  nickname      TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'joined',    -- pending | joined
  joined_at     INTEGER NOT NULL,
  PRIMARY KEY (room_id, user_id)
);

CREATE TABLE IF NOT EXISTS room_state (
  room_id          TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
  media_json       TEXT,
  state            TEXT NOT NULL DEFAULT 'idle',  -- idle | playing | paused
  position         REAL NOT NULL DEFAULT 0,
  base_server_time INTEGER NOT NULL DEFAULT 0,
  rate             REAL NOT NULL DEFAULT 1,
  seq              INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS messages (
  id            TEXT PRIMARY KEY,
  room_id       TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id       TEXT NOT NULL,
  type          TEXT NOT NULL DEFAULT 'text',     -- text | system | media
  text          TEXT NOT NULL DEFAULT '',
  meta_json     TEXT,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, created_at);

CREATE TABLE IF NOT EXISTS media_sessions (
  id            TEXT PRIMARY KEY,
  room_id       TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  source_path   TEXT NOT NULL,
  mode          TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);
`);

// 增量迁移：room_members.role（角色预设 0-3；NULL = 旧的无角色记录）
const memberCols = db.prepare('PRAGMA table_info(room_members)').all() as { name: string }[];
if (!memberCols.some((c) => c.name === 'role')) db.exec('ALTER TABLE room_members ADD COLUMN role INTEGER');

// 增量迁移：room_state.audio_track（房间当前选中的音轨下标；NULL = 未指定，各端用片源默认轨）
const stateCols = db.prepare('PRAGMA table_info(room_state)').all() as { name: string }[];
if (!stateCols.some((c) => c.name === 'audio_track')) db.exec('ALTER TABLE room_state ADD COLUMN audio_track INTEGER');

export function now(): number {
  return Date.now();
}

export function cleanExpiredSessions() {
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now());
}
