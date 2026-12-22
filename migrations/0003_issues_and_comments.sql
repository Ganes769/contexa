CREATE TABLE issues (
    installation_id INTEGER NOT NULL,
    repository_id INTEGER NOT NULL,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    id INTEGER NOT NULL,
    title TEXT,
    body TEXT,
    author TEXT,
    url TEXT,
    state TEXT,
    updated_at TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (installation_id, repository_id, number)
);

-- GitHub uses the same number space for issues and PRs. Discussion comments
-- and inline review comments have independent ID spaces.
CREATE TABLE github_comments (
    installation_id INTEGER NOT NULL,
    repository_id INTEGER NOT NULL,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('discussion', 'review')),
    id INTEGER NOT NULL,
    author TEXT,
    body TEXT,
    url TEXT,
    path TEXT,
    line INTEGER,
    updated_at TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (installation_id, repository_id, kind, id)
);

CREATE INDEX github_comments_thread
    ON github_comments (installation_id, repository_id, number, kind, deleted, id);
