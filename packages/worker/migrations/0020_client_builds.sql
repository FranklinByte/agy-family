CREATE TABLE IF NOT EXISTS client_builds (
  channel TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
