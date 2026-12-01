import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export function openDb(dataDir) {
  mkdirSync(join(dataDir, 'media'), { recursive: true });
  mkdirSync(join(dataDir, 'archives'), { recursive: true });
  const db = new Database(join(dataDir, 'storylife.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      username TEXT UNIQUE NOT NULL COLLATE NOCASE,
      email TEXT UNIQUE NOT NULL COLLATE NOCASE,
      password TEXT NOT NULL,          -- scrypt(authKey); authKey is derived client-side, the real password never leaves the device
      kdf_salt TEXT NOT NULL,          -- salt for the client-side PBKDF2
      wrapped_key TEXT NOT NULL,       -- user's story key, encrypted client-side (server can't read it)
      quota_bytes INTEGER NOT NULL,
      used_bytes INTEGER NOT NULL DEFAULT 0,
      uploaded_since_archive INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stories (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      size INTEGER NOT NULL,
      caption TEXT NOT NULL DEFAULT '',
      visibility TEXT NOT NULL CHECK (visibility IN ('private','public')),  -- public = friends + friends of friends
      created_at INTEGER NOT NULL,
      encrypted INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT NOT NULL DEFAULT '',
      moderation TEXT NOT NULL DEFAULT 'ok' CHECK (moderation IN ('pending','ok','review','blocked')),
      archive_id INTEGER
    );
    CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY,
      story_id TEXT NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
      reporter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reason TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      resolved INTEGER NOT NULL DEFAULT 0,
      UNIQUE (story_id, reporter_id)
    );
    CREATE INDEX IF NOT EXISTS stories_user ON stories(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS stories_public ON stories(visibility, created_at DESC);
    CREATE TABLE IF NOT EXISTS follows (
      follower_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      followee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (follower_id, followee_id)
    );
    CREATE TABLE IF NOT EXISTS archives (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      file TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0,
      story_count INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'building',
      created_at INTEGER NOT NULL
    );
  `);
  return db;
}
