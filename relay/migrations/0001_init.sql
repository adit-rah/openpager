-- One row per OpenPager server that pushes through this relay.
CREATE TABLE installations (
  id            TEXT PRIMARY KEY,
  secret_hash   TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER,
  push_count    INTEGER NOT NULL DEFAULT 0,
  disabled      INTEGER NOT NULL DEFAULT 0,
  note          TEXT
);
