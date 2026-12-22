-- Migration number: 0001 2026-12-22T18:33:30.984Z
CREATE TABLE IF NOT EXISTS prs (
    id INTEGER PRIMARY KEY,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    title TEXT NOT NULL,
    body TEXT,
    url TEXT NOT NULL,

    UNIQUE(repo, number)
);
