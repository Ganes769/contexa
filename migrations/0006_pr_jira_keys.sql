-- Jira-key-shaped strings from a pull request's title, body and branch, as the webhook last saw them.
CREATE TABLE pr_jira_keys (
  repo     TEXT NOT NULL,     -- owner/repo, lowercase
  number   INTEGER NOT NULL,  -- pull request number
  jira_key TEXT NOT NULL,     -- e.g. PAY-12, checked against the reader's projects when used
  PRIMARY KEY (repo, number, jira_key)
);
