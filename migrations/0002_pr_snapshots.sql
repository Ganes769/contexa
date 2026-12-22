-- Existing rows acquire these fields on their next delivery.
ALTER TABLE prs ADD COLUMN installation_id INTEGER;
ALTER TABLE prs ADD COLUMN repository_id INTEGER;
ALTER TABLE prs ADD COLUMN state TEXT;
ALTER TABLE prs ADD COLUMN updated_at TEXT;
ALTER TABLE prs ADD COLUMN author TEXT;

CREATE UNIQUE INDEX prs_thread ON prs (installation_id, repository_id, number);
