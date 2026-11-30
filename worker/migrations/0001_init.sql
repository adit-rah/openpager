-- OpenPager schema. All timestamps are unix epoch milliseconds.

CREATE TABLE devices (
  id            TEXT PRIMARY KEY,
  token         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL DEFAULT 'iPhone',
  environment   TEXT NOT NULL DEFAULT 'production' CHECK (environment IN ('production', 'sandbox')),
  enabled       INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  last_error    TEXT
);

CREATE TABLE alerts (
  id                TEXT PRIMARY KEY,
  dedup_key         TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('triggered', 'acknowledged', 'resolved')),
  severity          TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'warning', 'info')),
  title             TEXT NOT NULL,
  body              TEXT NOT NULL DEFAULT '',
  source            TEXT NOT NULL,
  service           TEXT,
  links             TEXT NOT NULL DEFAULT '[]',
  details           TEXT NOT NULL DEFAULT '{}',
  monitor_id        TEXT,
  occurrences       INTEGER NOT NULL DEFAULT 1,
  notify_count      INTEGER NOT NULL DEFAULT 0,
  silenced          INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  last_occurred_at  INTEGER NOT NULL,
  last_notified_at  INTEGER,
  acknowledged_at   INTEGER,
  resolved_at       INTEGER,
  snoozed_until     INTEGER
);

-- Only one open (non-resolved) alert per dedup key.
CREATE UNIQUE INDEX alerts_open_dedup ON alerts (dedup_key) WHERE status != 'resolved';
CREATE INDEX alerts_status_created ON alerts (status, created_at DESC);
CREATE INDEX alerts_created ON alerts (created_at DESC);

CREATE TABLE alert_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  alert_id    TEXT NOT NULL REFERENCES alerts (id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  type        TEXT NOT NULL,
  message     TEXT NOT NULL DEFAULT '',
  actor       TEXT NOT NULL DEFAULT 'system'
);
CREATE INDEX alert_events_alert ON alert_events (alert_id, created_at);
CREATE INDEX alert_events_type_created ON alert_events (type, created_at);

CREATE TABLE monitors (
  id                      TEXT PRIMARY KEY,
  name                    TEXT NOT NULL,
  type                    TEXT NOT NULL,
  config                  TEXT NOT NULL DEFAULT '{}',
  enabled                 INTEGER NOT NULL DEFAULT 1,
  interval_seconds        INTEGER NOT NULL DEFAULT 60,
  failure_threshold       INTEGER NOT NULL DEFAULT 2,
  recovery_threshold      INTEGER NOT NULL DEFAULT 1,
  severity                TEXT NOT NULL DEFAULT 'high',
  service                 TEXT,
  auto_resolve            INTEGER NOT NULL DEFAULT 1,
  state                   TEXT NOT NULL DEFAULT 'unknown' CHECK (state IN ('unknown', 'ok', 'failing')),
  consecutive_failures    INTEGER NOT NULL DEFAULT 0,
  consecutive_successes   INTEGER NOT NULL DEFAULT 0,
  last_checked_at         INTEGER,
  next_check_at           INTEGER NOT NULL DEFAULT 0,
  last_value              REAL,
  last_message            TEXT,
  heartbeat_token         TEXT UNIQUE,
  last_heartbeat_at       INTEGER,
  created_at              INTEGER NOT NULL,
  updated_at              INTEGER NOT NULL
);

CREATE TABLE silences (
  id          TEXT PRIMARY KEY,
  comment     TEXT NOT NULL DEFAULT '',
  matcher     TEXT NOT NULL DEFAULT '{}',
  starts_at   INTEGER NOT NULL,
  ends_at     INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE TABLE integration_keys (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  key_hash          TEXT NOT NULL UNIQUE,
  key_prefix        TEXT NOT NULL,
  default_severity  TEXT NOT NULL DEFAULT 'high',
  default_service   TEXT,
  created_at        INTEGER NOT NULL,
  last_used_at      INTEGER
);

CREATE TABLE settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);
