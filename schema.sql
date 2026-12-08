-- house-fixes database schema (Cloudflare D1 / SQLite)

CREATE TABLE IF NOT EXISTS issues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'normal',        -- urgent | normal | low
  status TEXT NOT NULL DEFAULT 'open',            -- open | seen | scheduled | waiting | fixed_check | done | declined | cancelled
  status_reason TEXT,                             -- reason for waiting / declined / cancelled
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  opened_at TEXT NOT NULL,                        -- created, or last reopened (used for overdue flags)
  status_changed_at TEXT NOT NULL,
  seen_at TEXT,
  sched_start TEXT,
  sched_end TEXT,
  fixed_at TEXT,
  closed_at TEXT
);

-- Timeline: comments and every status change
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id INTEGER NOT NULL,
  author_role TEXT NOT NULL,                      -- tenant | landlord | system
  author_name TEXT NOT NULL,
  type TEXT NOT NULL,                             -- comment | status | proposal | created
  body TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_issue ON events(issue_id);

-- Repair time proposals from the landlord
CREATE TABLE IF NOT EXISTS proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id INTEGER NOT NULL,
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',         -- pending | accepted | rejected
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_proposals_issue ON proposals(issue_id);

-- Photos and videos (files live in R2)
CREATE TABLE IF NOT EXISTS media (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id INTEGER NOT NULL,
  event_id INTEGER,                               -- set when attached to a comment
  r2_key TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  filename TEXT NOT NULL DEFAULT '',
  uploaded_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_issue ON media(issue_id);

CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,
  role TEXT NOT NULL,                             -- tenant | landlord
  email TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS login_tokens (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- SMS alerts
CREATE TABLE IF NOT EXISTS contacts (
  who TEXT PRIMARY KEY,                           -- tenant email, or 'landlord'
  phone TEXT,
  sms_on INTEGER NOT NULL DEFAULT 0,
  consent_at TEXT,                                -- when they ticked "I agree to receive texts"
  consent_text TEXT,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  who TEXT NOT NULL,
  issue_id INTEGER,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  status TEXT
);
