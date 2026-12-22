import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";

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

type Ctx = { gh: Octokit; owner: string; repo: string };

async function pullRequest({ gh, owner, repo }: Ctx, pull_number: number) {
  const [pr, files, comments, reviews, commits] = await Promise.all([
    gh.rest.pulls.get({ owner, repo, pull_number }),
    gh.rest.pulls.listFiles({ owner, repo, pull_number, per_page: 50 }),
    gh.rest.issues.listComments({ owner, repo, issue_number: pull_number, per_page: 30 }),
    gh.rest.pulls.listReviewComments({ owner, repo, pull_number, per_page: 30 }),
    gh.rest.pulls.listCommits({ owner, repo, pull_number, per_page: 30 }),
  ]);
  return {
    kind: "pull_request",
    number: pr.data.number,
    url: pr.data.html_url,
    title: pr.data.title,
    author: pr.data.user?.login,
    state: pr.data.merged_at ? "merged" : pr.data.state,
    created: pr.data.created_at,
    merged: pr.data.merged_at,
    description: cut(pr.data.body, 4000),
    commits: commits.data.map((c) => ({ sha: c.sha.slice(0, 7), message: cut(c.commit.message, 300) })),
    files: files.data.map((f) => ({ path: f.filename, status: f.status, patch: cut(f.patch, 1500) })),
    discussion: comments.data.map((c) => ({ by: c.user?.login, text: cut(c.body, 800) })),
    review_comments: reviews.data.map((c) => ({ by: c.user?.login, path: c.path, line: c.line, text: cut(c.body, 800) })),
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

export async function gatherEvidence(env: Env, query: string, repoInput?: string) {
  const ctx = { gh: client(env), ...resolveRepo(env, repoInput) };
  const q = query.trim();

  const prNumber = q.match(/^(?:pr\s*)?#?\s*(\d+)$/i) ?? q.match(/\/pull\/(\d+)/);
  if (prNumber) return pullRequest(ctx, Number(prNumber[1]));

  if (/^[\w./-]+$/.test(q) && /[./]/.test(q)) {
    const found = await file(ctx, q.replace(/^\.?\//, ""));
    if (found) return found;
  }
  return topic(ctx, q);
}
