CREATE TABLE jira_links (
  github_id      INTEGER PRIMARY KEY,   -- ties the Jira link to the GitHub identity
  cloud_id       TEXT NOT NULL,         -- which Jira site (Atlassian's internal site id)
  site_url       TEXT NOT NULL,         -- e.g. https://yourteam.atlassian.net
  access_token   TEXT NOT NULL,
  refresh_token  TEXT NOT NULL,
  expires_at     INTEGER NOT NULL       -- unix seconds
);