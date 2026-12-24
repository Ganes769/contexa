CREATE TABLE github_sessions (
  session_hash TEXT PRIMARY KEY,
  github_id INTEGER NOT NULL,
  login TEXT NOT NULL,
  access_token TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX github_sessions_expiry ON github_sessions(expires_at);
