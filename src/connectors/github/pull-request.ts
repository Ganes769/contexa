import { candidateKeys } from "../jira/link";
import type { Thread } from "./types";

const MAX_JIRA_KEYS = 20;

export interface PullRequest {
  id: number;
  installation_id: number;
  repository_id: number;
  repo: string;
  number: number;
  title: string;
  body: string | null;
  author: string | null;
  url: string;
  state: "open" | "closed" | "merged";
  updated_at: string;
}

/** False when the stored pull request is as new or newer, so nothing was written. */
export async function upsertPullRequest(db: D1Database, pr: PullRequest): Promise<boolean> {
  // A rename can conflict on GitHub's PR ID, a normal update on (repo, number).
  // Compare timestamps inside the write so concurrent deliveries cannot race.
  const query = `
    INSERT INTO prs (id, installation_id, repository_id, repo, number, title, body, author, url, state, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET
      id = excluded.id,
      installation_id = excluded.installation_id,
      repository_id = excluded.repository_id,
      repo = excluded.repo,
      number = excluded.number,
      title = excluded.title,
      body = excluded.body,
      author = excluded.author,
      url = excluded.url,
      state = excluded.state,
      updated_at = excluded.updated_at
    WHERE prs.updated_at IS NULL OR excluded.updated_at > prs.updated_at
  `;
  const { meta } = await db
    .prepare(query)
    .bind(
      pr.id,
      pr.installation_id,
      pr.repository_id,
      pr.repo,
      pr.number,
      pr.title,
      pr.body,
      pr.author,
      pr.url,
      pr.state,
      pr.updated_at,
    )
    .run();
  return meta.changes > 0;
}

/** Replaces the Jira keys kept for a pull request with the ones written in `texts`. */
export async function storeJiraKeys(db: D1Database, pr: PullRequest, texts: unknown[]): Promise<void> {
  const repo = pr.repo.toLowerCase();
  const insert = db.prepare("INSERT INTO pr_jira_keys (repo, number, jira_key) VALUES (?, ?, ?)");
  await db.batch([
    db.prepare("DELETE FROM pr_jira_keys WHERE repo = ? AND number = ?").bind(repo, pr.number),
    ...candidateKeys(texts)
      .slice(0, MAX_JIRA_KEYS)
      .map((key) => insert.bind(repo, pr.number, key)),
  ]);
}

export function getPullRequest(db: D1Database, thread: Thread) {
  return db
    .prepare(`
    SELECT id, installation_id, repository_id, repo, number, title, body, author, url, state, updated_at
    FROM prs
    WHERE installation_id = ? AND repository_id = ? AND number = ?
  `)
    .bind(thread.installationId, thread.repositoryId, thread.number)
    .first<PullRequest>();
}
