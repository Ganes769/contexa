import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";
import { getComments, type CommentKind } from "./connectors/github/comment";
import { getIssue } from "./connectors/github/issue";
import { getPullRequest } from "./connectors/github/pull-request";
import { jiraForEvidence, jiraIssueEvidence, parseJiraQuery } from "./connectors/jira/link";

const cut = (text: string | null | undefined, max: number) =>
  !text ? "" : text.length > max ? `${text.slice(0, max)}\n…[truncated]` : text;

function client(env: Env) {
  return new Octokit({
    authStrategy: createAppAuth,
    auth: {
      appId: env.GITHUB_APP_ID,
      privateKey: env.GITHUB_PRIVATE_KEY.replace(/\\n/g, "\n"),
      installationId: Number(env.GITHUB_INSTALLATION_ID),
    },
  });
}

type Ctx = { gh: Octokit; owner: string; repo: string; userScoped: boolean };

// Only a GitHub server error permits substituting a webhook snapshot.
// Authorization failures, missing resources and network errors fail closed.
function serverError(error: unknown): Error {
  const status = (error as { status?: number })?.status;
  if (error instanceof Error && status && status >= 500 && status < 600) return error;
  throw error;
}

async function threadEvidence(env: Env, ctx: Ctx, number: number, kind: "issue" | "pull_request") {
  const { gh, owner, repo } = ctx;
  const issue = { owner, repo, issue_number: number };
  const pull = { owner, repo, pull_number: number };
  const [details, comments, reviews] = await Promise.all([
    (kind === "issue" ? gh.rest.issues.get(issue) : gh.rest.pulls.get(pull)).catch(serverError),
    gh.rest.issues.listComments({ ...issue, per_page: 30 }).catch(serverError),
    kind === "pull_request"
      ? gh.rest.pulls.listReviewComments({ ...pull, per_page: 30 }).catch(serverError)
      : undefined,
  ]);

  // Require live evidence of access to the thread. A repository name alone may
  // also refer to a different repository after a transfer, deletion or rename.
  if (details instanceof Error && comments instanceof Error) throw details;
  const needsSnapshot =
    details instanceof Error || comments instanceof Error || reviews instanceof Error;
  if (ctx.userScoped && needsSnapshot) throw [details, comments, reviews].find((r) => r instanceof Error);
  const thread = needsSnapshot
    ? {
        installationId: Number(env.GITHUB_INSTALLATION_ID),
        repositoryId: (await gh.rest.repos.get({ owner, repo })).data.id,
        number,
      }
    : null;

  async function metadata() {
    if (details instanceof Error) {
      if (!thread) throw details;
      const stored =
        kind === "issue"
          ? await getIssue(env.contexa_db, thread)
          : await getPullRequest(env.contexa_db, thread);
      if (!stored) throw details;
      return {
        author: stored.author,
        title: stored.title,
        url: stored.url,
        state: stored.state,
        description: cut(stored.body, 4000),
        metadata_source: "GitHub webhook snapshot",
        updated: stored.updated_at,
      };
    }
    const item = details.data;
    const merged = "merged_at" in item ? item.merged_at : undefined;
    return {
      title: item.title,
      url: item.html_url,
      author: item.user?.login,
      ...("head" in item && { branch: item.head?.ref }),
      state: merged ? "merged" : item.state,
      created: item.created_at,
      merged,
      description: cut(item.body, 4000),
    };
  }

  async function storedComments(kind: CommentKind, error: Error) {
    if (!thread) throw error;
    const rows = await getComments(env.contexa_db, thread, kind);
    if (!rows.length) throw error;
    return rows.map((c) => ({
      by: c.author,
      text: cut(c.body, 800),
      url: c.url,
      ...(kind === "review" && { path: c.path, line: c.line }),
      source: "GitHub webhook snapshot",
      updated: c.updated_at,
    }));
  }

  return {
    kind,
    number,
    ...(await metadata()),
    discussion:
      comments instanceof Error
        ? await storedComments("discussion", comments)
        : comments.data.map((c) => ({ by: c.user?.login, text: cut(c.body, 800), url: c.html_url })),
    review_comments:
      reviews instanceof Error
        ? await storedComments("review", reviews)
        : reviews?.data.map((c) => ({
            by: c.user?.login,
            path: c.path,
            line: c.line,
            text: cut(c.body, 800),
            url: c.html_url,
          })),
  };
}

async function pullRequest(env: Env, ctx: Ctx, pull_number: number) {
  const { gh, owner, repo } = ctx;
  const [pr, files, commits] = await Promise.all([
    threadEvidence(env, ctx, pull_number, "pull_request"),
    gh.rest.pulls.listFiles({ owner, repo, pull_number, per_page: 50 }),
    gh.rest.pulls.listCommits({ owner, repo, pull_number, per_page: 30 }),
  ]);
  return {
    ...pr,
    commits: commits.data.map((c) => ({ sha: c.sha.slice(0, 7), message: cut(c.commit.message, 300) })),
    files: files.data.map((f) => ({ path: f.filename, status: f.status, patch: cut(f.patch, 1500) })),
  };
}

async function file({ gh, owner, repo }: Ctx, path: string) {
  const commits = await gh.rest.repos.listCommits({ owner, repo, path, per_page: 10 });
  if (commits.data.length === 0) return null;

  const [content, ...prs] = await Promise.all([
    gh.rest.repos.getContent({ owner, repo, path }).catch(() => null),
    ...commits.data.slice(0, 5).map((c) =>
      gh.rest.repos.listPullRequestsAssociatedWithCommit({ owner, repo, commit_sha: c.sha }),
    ),
  ]);

  let text = "";
  if (content && !Array.isArray(content.data) && content.data.type === "file" && "content" in content.data) {
    const bytes = Uint8Array.from(atob(content.data.content.replace(/\n/g, "")), (ch) => ch.charCodeAt(0));
    text = cut(new TextDecoder().decode(bytes), 6000);
  }

  const seen = new Set<number>();
  const pullRequests = prs.flatMap((r) => r.data)
    .filter((p) => !seen.has(p.number) && seen.add(p.number))
    .map((p) => ({ number: p.number, title: p.title, url: p.html_url, description: cut(p.body, 1500) }));

  return {
    kind: "file",
    path,
    content: text,
    history: commits.data.map((c) => ({
      sha: c.sha.slice(0, 7),
      author: c.commit.author?.name,
      date: c.commit.author?.date,
      message: cut(c.commit.message, 500),
    })),
    pull_requests: pullRequests,
  };
}

async function topic({ gh, owner, repo }: Ctx, query: string) {
  // Drop search qualifiers so the search stays inside the allowed repo.
  const terms = query.replace(/\b[a-z-]+:\S+/gi, " ").trim();
  const result = await gh.rest.search.issuesAndPullRequests({
    q: `${terms} repo:${owner}/${repo} is:pr`,
    per_page: 5,
  });
  return {
    kind: "topic",
    query: terms,
    pull_requests: result.data.items.map((p) => ({
      number: p.number,
      title: p.title,
      url: p.html_url,
      state: p.state,
      description: cut(p.body, 1500),
    })),
  };
}

// "repo" or "owner/repo"; defaults to the configured repo. Access is limited to
// whatever the GitHub App installation can read.
export function resolveRepo(env: Env, input?: string) {
  const value = input?.trim();
  if (!value) return { owner: env.GITHUB_ALLOWED_OWNER, repo: env.GITHUB_ALLOWED_REPO };
  const match = value.match(/^(?:([\w.-]+)\/)?([\w.-]+)$/);
  if (!match) throw new Error(`Invalid repo "${value}". Use "repo" or "owner/repo".`);
  return { owner: match[1] ?? env.GITHUB_ALLOWED_OWNER, repo: match[2] };
}

export function resolveSubject(env: Env, query: string, repoInput?: string) {
  const q = query.trim();
  const link = q.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/(\d+)(?:[/?#].*)?$/i);
  const { owner, repo } = resolveRepo(env, repoInput?.trim() || link?.[1]);
  if (link && link[1].toLowerCase() !== `${owner}/${repo}`.toLowerCase()) {
    throw new Error("Invalid repo. The GitHub link and repo argument refer to different repositories.");
  }
  return {
    owner,
    repo,
    subject: link ? `${link[2].toLowerCase() === "issues" ? "issue" : "PR"} ${link[3]}` : q,
  };
}

/** `githubId`: the signed-in user, whose linked Jira account (if any) adds the Jira side. */
export async function gatherEvidence(env: Env, query: string, repoInput?: string, userToken?: string, githubId?: number) {
  const { owner, repo, subject: q } = resolveSubject(env, query, repoInput);
  const ctx = { gh: userToken === undefined ? client(env) : new Octokit({ auth: userToken }), owner, repo, userScoped: userToken !== undefined };

  const jiraSubject = githubId === undefined ? null : parseJiraQuery(q);
  if (jiraSubject) {
    // Without a named repository, look across everything the default owner has.
    const scope = repoInput?.trim() ? `repo:${owner}/${repo}` : `user:${owner}`;
    return jiraIssueEvidence(env, ctx.gh, githubId!, jiraSubject, scope);
  }

  const evidence = await githubEvidence(env, ctx, q);
  if (githubId === undefined) return evidence;
  const jira = await jiraForEvidence(env, githubId, evidence);
  return jira ? { ...evidence, jira } : evidence;
}

async function githubEvidence(env: Env, ctx: Ctx, q: string) {
  const issueNumber = q.match(/^issue\s*#?\s*(\d+)$/i);
  if (issueNumber) return threadEvidence(env, ctx, Number(issueNumber[1]), "issue");

  const prNumber = q.match(/^(?:pr\s*)?#?\s*(\d+)$/i) ?? q.match(/\/pull\/(\d+)/);
  if (prNumber) return pullRequest(env, ctx, Number(prNumber[1]));

  if (/^[\w./-]+$/.test(q) && /[./]/.test(q)) {
    const found = await file(ctx, q.replace(/^\.?\//, ""));
    if (found) return found;
  }
  return topic(ctx, q);
}
