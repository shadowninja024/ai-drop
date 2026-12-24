-- ai-drop-telegram D1 schema.
-- Apply with:  npx wrangler d1 execute ai-drop --remote --file=./schema.sql
-- Only SHA-256 hashes of share tokens / upload keys / delete keys are stored.

CREATE TABLE IF NOT EXISTS files (
  id              TEXT PRIMARY KEY,          -- upload id (UUID)
  token_hash      TEXT UNIQUE,               -- SHA-256 of share token, set at complete
  upload_key_hash TEXT NOT NULL,             -- SHA-256 of upload key
  delete_key_hash TEXT,                      -- SHA-256 of delete key, set at complete
  filename        TEXT NOT NULL,             -- sanitized original filename
  content_type    TEXT NOT NULL,
  size            INTEGER NOT NULL,          -- total bytes
  part_size       INTEGER NOT NULL,          -- bytes per part (last part may be smaller)
  part_count      INTEGER NOT NULL,
  ttl_seconds     INTEGER NOT NULL,          -- 3600 / 21600 / 86400 / 604800
  status          TEXT NOT NULL DEFAULT 'uploading',  -- 'uploading' | 'ready'
  created_at      INTEGER NOT NULL,          -- unix seconds, upload init
  expires_at      INTEGER,                   -- unix seconds, set at complete
  completed_at    INTEGER                    -- unix seconds, set at complete
);

CREATE TABLE IF NOT EXISTS parts (
  file_id          TEXT NOT NULL REFERENCES files(id),
  idx              INTEGER NOT NULL,         -- 0-based part index
  message_id       INTEGER NOT NULL,         -- Telegram message id in storage channel
  telegram_file_id TEXT NOT NULL,            -- Telegram document file_id (for getFile)
  size             INTEGER NOT NULL,         -- bytes in this part
  PRIMARY KEY (file_id, idx)
);

CREATE INDEX IF NOT EXISTS idx_files_expiry ON files (status, expires_at);
CREATE INDEX IF NOT EXISTS idx_files_created ON files (status, created_at);

-- Bot-app big files: a user sends one file (up to 2 GB, 4 GB Premium) to
-- the bot inside Telegram; the bot copies it to the storage channel and
-- resends it by file_id (resending has no Bot API size limit). The Worker
-- never downloads these bytes (getFile stops at 20 MB).
-- Existing deployments: re-applying this file is safe (IF NOT EXISTS).
CREATE TABLE IF NOT EXISTS bot_files (
  id                 TEXT PRIMARY KEY,       -- short id for inline-button callbacks
  token_hash         TEXT UNIQUE NOT NULL,   -- SHA-256 of share token
  file_id            TEXT NOT NULL,          -- Telegram file_id (resend, no size limit)
  file_unique_id     TEXT,
  kind               TEXT NOT NULL,          -- document|video|audio|photo|animation|voice|video_note
  filename           TEXT NOT NULL,          -- sanitized display filename
  mime               TEXT,
  size               INTEGER,                -- bytes, if Telegram reported it
  channel_message_id INTEGER,                -- copy in the storage channel
  source_chat_id     INTEGER NOT NULL,       -- uploader's private chat with the bot
  source_message_id  INTEGER NOT NULL,       -- original message in that chat
  uploader_id        INTEGER NOT NULL,       -- Telegram user id of uploader
  expires_at         INTEGER NOT NULL,       -- unix seconds
  created_at         INTEGER NOT NULL,       -- unix seconds
  downloads          INTEGER NOT NULL DEFAULT 0,
  status             TEXT NOT NULL DEFAULT 'ready',  -- 'ready' | 'expired'
  UNIQUE (source_chat_id, source_message_id)         -- webhook-retry idempotency
);

CREATE INDEX IF NOT EXISTS idx_bot_files_expiry ON bot_files (status, expires_at);
