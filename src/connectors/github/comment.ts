import type { CommentPayload, Thread } from "./types";

export type CommentKind = "discussion" | "review";

export async function storeComment(db: D1Database, payload: CommentPayload) {
  const { action, installation, repository, comment } = payload;
  const removed = action === "deleted";
  const review = "pull_request" in payload;
  const number = review ? payload.pull_request.number : payload.issue.number;

  // Comments can arrive before their parent. Only reject a known deleted parent.
  await db
    .prepare(`
    INSERT INTO github_comments (
      installation_id, repository_id, repo, number, kind, id, author, body, url,
      path, line, updated_at, deleted
    )
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13
    WHERE NOT EXISTS (
      SELECT 1 FROM issues
      WHERE installation_id = ?1 AND repository_id = ?2 AND number = ?4 AND deleted = 1
    )
    ON CONFLICT (installation_id, repository_id, kind, id) DO UPDATE SET
      repo = excluded.repo,
      number = excluded.number,
      author = excluded.author,
      body = excluded.body,
      url = excluded.url,
      path = excluded.path,
      line = excluded.line,
      updated_at = excluded.updated_at,
      deleted = excluded.deleted
    WHERE github_comments.deleted = 0
      AND (excluded.deleted = 1 OR excluded.updated_at > github_comments.updated_at)
  `)
    .bind(
      installation.id,
      repository.id,
      repository.full_name,
      number,
      review ? "review" : "discussion",
      comment.id,
      removed ? null : (comment.user?.login ?? null),
      removed ? null : comment.body,
      removed ? null : comment.html_url,
      review && !removed ? payload.comment.path : null,
      review && !removed ? (payload.comment.line ?? payload.comment.original_line ?? null) : null,
      comment.updated_at,
      Number(removed),
    )
    .run();
}

export async function getComments(db: D1Database, thread: Thread, kind: CommentKind) {
  const { results } = await db
    .prepare(`
    SELECT author, body, url, path, line, updated_at FROM github_comments
    WHERE installation_id = ? AND repository_id = ? AND number = ? AND kind = ? AND deleted = 0
    ORDER BY id LIMIT 30
  `)
    .bind(thread.installationId, thread.repositoryId, thread.number, kind)
    .all<{
      author: string | null;
      body: string | null;
      url: string;
      path: string | null;
      line: number | null;
      updated_at: string;
    }>();
  return results;
}
