-- 只有建表语句；审核内容、盐值、摘要都不进仓库。
CREATE TABLE docs (
  doc_id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('published','issued','opened','decided','fetched','expired','locked','revoked')),
  title TEXT,
  intro TEXT,
  item_count INTEGER NOT NULL,
  has_content INTEGER NOT NULL DEFAULT 1,
  salt TEXT,
  digest TEXT,
  fails INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  token_digest TEXT,
  token_expires INTEGER,
  created_at INTEGER NOT NULL,
  opened_at INTEGER,
  decided_at INTEGER,
  fetched_at INTEGER
);
CREATE INDEX docs_token ON docs (token_digest);
CREATE TABLE items (
  doc_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  title TEXT,
  body TEXT,
  verdict TEXT CHECK (verdict IS NULL OR verdict IN ('pass','reject','revise')),
  comment TEXT,
  PRIMARY KEY (doc_id, seq)
);
CREATE TABLE nonces (nonce TEXT PRIMARY KEY, seen_at INTEGER NOT NULL);
