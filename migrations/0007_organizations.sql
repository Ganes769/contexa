-- Organizations that installed the GitHub App. These record what GitHub said; they never grant access.
CREATE TABLE organizations (
  id            INTEGER PRIMARY KEY,
  github_org_id INTEGER NOT NULL UNIQUE,
  name          TEXT NOT NULL,            -- the org's login
  installed_at  INTEGER NOT NULL          -- unix seconds, first recorded
);

CREATE TABLE installations (
  id              INTEGER PRIMARY KEY,
  org_id          INTEGER NOT NULL UNIQUE REFERENCES organizations(id),
  installation_id INTEGER NOT NULL UNIQUE,  -- changes if the App is reinstalled
  repo_selection  TEXT NOT NULL             -- 'all' or 'selected'
);

CREATE TABLE org_members (
  org_id         INTEGER NOT NULL REFERENCES organizations(id),
  github_user_id INTEGER NOT NULL,
  role           TEXT NOT NULL,           -- 'admin' or 'member'
  PRIMARY KEY (org_id, github_user_id)
);
