import type { IssuePayload, Thread } from "./types";

export async function storeIssue(db: D1Database, payload: IssuePayload) {
  const { action, installation, repository, issue } = payload;
  // Keep only identifying fields after deletion so delayed events cannot restore text.
  const removed = action === "deleted" || action === "transferred";
  const upsert = db
    .prepare(`
    INSERT INTO issues (
      installation_id, repository_id, repo, number, id, title, body, author, url, state,
      updated_at, deleted
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (installation_id, repository_id, number) DO UPDATE SET
      repo = excluded.repo,
      title = excluded.title,
      body = excluded.body,
      author = excluded.author,
      url = excluded.url,
      state = excluded.state,
      updated_at = excluded.updated_at,
      deleted = excluded.deleted
    WHERE issues.deleted = 0 AND (excluded.deleted = 1 OR excluded.updated_at > issues.updated_at)
  `)
    .bind(
      installation.id,
      repository.id,
      repository.full_name,
      issue.number,
      issue.id,
      removed ? null : issue.title,
      removed ? null : issue.body,
      removed ? null : (issue.user?.login ?? null),
      removed ? null : issue.html_url,
      removed ? null : issue.state,
      issue.updated_at,
      Number(removed),
    );

  if (!removed) {
    await upsert.run();
    return;
  }

  await db.batch([
    upsert,
    db
      .prepare(`
      DELETE FROM github_comments
      WHERE installation_id = ? AND repository_id = ? AND number = ?
    `)
      .bind(installation.id, repository.id, issue.number),
  ]);
}

export function getIssue(db: D1Database, thread: Thread) {
  return db
    .prepare(`
    SELECT number, title, body, author, url, state, updated_at FROM issues
    WHERE installation_id = ? AND repository_id = ? AND number = ? AND deleted = 0
  `)
    .bind(thread.installationId, thread.repositoryId, thread.number)
    .first<{
      number: number;
      title: string;
      body: string | null;
      author: string | null;
      url: string;
      state: string;
      updated_at: string;
    }>();
}
