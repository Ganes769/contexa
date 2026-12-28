import { cut, type Ctx } from "./github";

/*
 * Why some lines exist: who last changed them (blame), how they evolved before that, and the
 * pull requests, review comments and issues behind each change. One question makes at most
 * 33 GitHub and 11 Jira requests; keep these caps in step with the Workers limit of 50 per
 * invocation on the Free plan.
 */
const MAX_LINES = 200;
const CONTEXT_LINES = 3;
const MAX_BLAME_COMMITS = 8;
const SCAN_COMMITS = 10;
const MAX_CHANGES = 6;
const MAX_PRS = 4;
const MAX_ISSUES = 2;
const MAX_REVIEW_COMMENTS = 10;
/** A branch name in a file link may contain slashes, so a few splits of ref and path are tried. */
const MAX_LINK_SPLITS = 3;

type LineQuery = { targets: { ref: string; path: string }[]; start: number; end: number };

const invalid = (reason: string) => new Error(`Invalid lines: ${reason}`);
const notFound = () => Object.assign(new Error("Not found"), { status: 404 });

/** `src/a.ts:40-45`, `src/a.ts#L40-L45`, either with `@ref`, or a GitHub file link; null otherwise. */
export function parseLineQuery(query: string): LineQuery | null {
  const q = query.trim();
  const link = q.match(
    /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/blob\/([^?#\s]+)(?:\?[^#\s]*)?#L(\d+)(?:C\d+)?(?:-L(\d+)(?:C\d+)?)?$/i,
  );
  // A path has a dot or a slash, so `localhost:8787`-like topics without one are left alone.
  const short = q.match(/^(?=[^\s:#]*[./])([^\s:#]+)(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-L?(\d+))?)(?:@([^\s@]+))?$/);
  if (!link && !short) return null;

  let targets: LineQuery["targets"];
  if (link) {
    const parts = link[1].split("/").map(decodeURIComponent);
    targets = parts
      .slice(1, MAX_LINK_SPLITS + 1)
      .map((_, i) => ({ ref: parts.slice(0, i + 1).join("/"), path: parts.slice(i + 1).join("/") }));
    if (!targets.length) return null;
  } else {
    targets = [{ ref: short![6] ?? "HEAD", path: short![1].replace(/^\.?\//, "") }];
  }

  const start = Number(link ? link[2] : (short![2] ?? short![4]));
  const end = Number((link ? link[3] : (short![3] ?? short![5])) ?? start);
  if (start < 1 || end < start) throw invalid("use a range such as 40-45, counting from line 1.");
  if (end - start + 1 > MAX_LINES) throw invalid(`ask about at most ${MAX_LINES} lines at a time.`);
  return { targets, start, end };
}

type BlameCommit = {
  oid: string;
  message: string;
  committedDate: string;
  url: string;
  author: { name: string | null; user: { login: string } | null } | null;
  associatedPullRequests: { nodes: Pull[] };
};
type BlameRange = { startingLine: number; endingLine: number; commit: BlameCommit };
type Pull = {
  number: number;
  title: string;
  url: string;
  body: string | null;
  headRefName: string;
  state: string;
  mergedAt: string | null;
};

const BLAME = `query ($owner: String!, $repo: String!, $ref: String!, $path: String!) {
  repository(owner: $owner, name: $repo) {
    object(expression: $ref) {
      ... on Commit {
        oid
        blame(path: $path) {
          ranges {
            startingLine
            endingLine
            commit {
              oid
              message
              committedDate
              url
              author { name user { login } }
              associatedPullRequests(first: 2) {
                nodes { number title url body headRefName state mergedAt }
              }
            }
          }
        }
      }
    }
  }
}`;

async function blame({ gh, owner, repo }: Ctx, ref: string, path: string) {
  type Result = { repository: { object: { oid?: string; blame?: { ranges: BlameRange[] } } | null } | null };
  let data: Result;
  try {
    data = await gh.graphql<Result>(BLAME, { owner, repo, ref, path });
  } catch (error) {
    // GraphQL reports failures in a 200 response, without the HTTP status the callers map.
    const errors = (error as { errors?: { type?: string; message: string }[] }).errors;
    if (!errors) throw error;
    if (errors.some((e) => e.type === "NOT_FOUND" || /could not resolve|no such/i.test(e.message))) throw notFound();
    // The message for a missing path isn't dependable; reading the file throws its own 404.
    await fileAt({ gh, owner, repo, userScoped: true }, path, ref);
    throw Object.assign(new Error("GitHub rejected the blame query"), { status: 502 });
  }
  const commit = data.repository?.object;
  if (!commit?.oid || !commit.blame) throw notFound();
  return { oid: commit.oid, ranges: commit.blame.ranges };
}

async function fileAt({ gh, owner, repo }: Ctx, path: string, ref: string) {
  const { data } = await gh.rest.repos.getContent({ owner, repo, path, ref, mediaType: { format: "raw" } });
  // A directory comes back as a list, even when raw content is asked for.
  if (Array.isArray(data)) throw notFound();
  const raw = data as unknown as string | ArrayBuffer;
  const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
  return text.replace(/\n$/, "").split("\n").map((line) => line.replace(/\r$/, ""));
}

/** The text two versions of a line are matched by; short lines such as `}` match too much. */
function normalize(line: string) {
  const text = line.trim().replace(/\s+/g, " ");
  return text.length < 4 ? null : text;
}

/** The removed and added lines of each hunk in a unified diff. */
function hunks(patch: string) {
  const all: { removed: string[]; added: string[] }[] = [];
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) all.push({ removed: [], added: [] });
    else if (line.startsWith("-")) all[all.length - 1]?.removed.push(line.slice(1));
    else if (line.startsWith("+")) all[all.length - 1]?.added.push(line.slice(1));
  }
  return all;
}

/**
 * Earlier versions of the lines, newest first. Follows the text of the lines rather than their
 * numbers, which shift between commits. Renames aren't followed.
 */
async function evolution({ gh, owner, repo }: Ctx, path: string, oid: string, current: string[]) {
  let commits;
  try {
    commits = (await gh.rest.repos.listCommits({ owner, repo, sha: oid, path, per_page: SCAN_COMMITS })).data;
  } catch {
    return { changes: [], scanned: { commits: 0, unavailable: true } };
  }
  const diffs = await Promise.allSettled(
    commits.map((c) =>
      // A merge repeats the changes of the commits it brings in, which are listed themselves.
      c.parents && c.parents.length > 1 ? null : gh.rest.repos.getCommit({ owner, repo, ref: c.sha }),
    ),
  );

  const tracked = new Set(current.flatMap((line) => normalize(line) ?? []));
  const changes = [];
  let scanned = 0;
  let skipped = 0;
  let created = false;
  while (scanned < commits.length && changes.length < MAX_CHANGES && !created) {
    const commit = commits[scanned];
    const diff = diffs[scanned++];
    if (diff.status === "rejected") {
      skipped++;
      continue;
    }
    if (!diff.value) continue;
    const file = diff.value.data.files?.find((f) => f.filename === path);
    created = file?.status === "added";
    if (!file?.patch) {
      // GitHub leaves out large diffs.
      skipped++;
      continue;
    }
    const matched = hunks(file.patch).filter((h) =>
      h.added.some((line) => tracked.has(normalize(line) ?? "")),
    );
    if (!matched.length) continue;
    const before = matched.flatMap((h) => h.removed);
    changes.push({
      sha: commit.sha,
      date: commit.commit.author?.date,
      author: commit.author?.login ?? commit.commit.author?.name,
      message: cut(commit.commit.message, 500),
      url: commit.html_url,
      before: cut(before.join("\n"), 1500),
      after: cut(matched.flatMap((h) => h.added).join("\n"), 1500),
    });
    for (const line of before) {
      const text = normalize(line);
      if (text) tracked.add(text);
    }
  }
  const unscanned = scanned < commits.length || commits.length === SCAN_COMMITS;
  return {
    changes,
    scanned: {
      commits: scanned,
      ...(skipped && { skipped }),
      ...(!created && unscanned && { more_history_exists: true }),
    },
  };
}

/** Jira keys the webhook saw on these pull requests; none if the table isn't there yet. */
async function storedKeys(env: Env, { owner, repo }: Ctx, numbers: number[]) {
  if (!numbers.length) return [];
  try {
    const { results } = await env.contexa_db
      .prepare(
        `SELECT number, jira_key FROM pr_jira_keys WHERE repo = ? AND number IN (${numbers.map(() => "?").join(", ")})`,
      )
      .bind(`${owner}/${repo}`.toLowerCase(), ...numbers)
      .all<{ number: number; jira_key: string }>();
    return results;
  } catch {
    return [];
  }
}

async function pullDetails({ gh, owner, repo }: Ctx, path: string, pull: Pull) {
  const closes = [...(pull.body ?? "").matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+#(\d+)/gi)];
  const issueNumbers = [...new Set(closes.map((m) => Number(m[1])))].slice(0, MAX_ISSUES);
  const [comments, ...issues] = await Promise.allSettled([
    gh.rest.pulls.listReviewComments({ owner, repo, pull_number: pull.number, per_page: 100 }),
    ...issueNumbers.map((issue_number) => gh.rest.issues.get({ owner, repo, issue_number })),
  ]);
  return {
    number: pull.number,
    title: pull.title,
    url: pull.url,
    state: pull.mergedAt ? "merged" : pull.state.toLowerCase(),
    branch: pull.headRefName,
    description: cut(pull.body, 1500),
    review_comments:
      comments.status === "rejected"
        ? { unavailable: true }
        : comments.value.data
            .filter((c) => c.path === path)
            .slice(0, MAX_REVIEW_COMMENTS)
            .map((c) => ({
              by: c.user?.login,
              line: c.line ?? c.original_line,
              outdated: c.line == null,
              // The commented line is at the end of the hunk.
              diff_hunk: (c.diff_hunk ?? "").slice(-600),
              text: cut(c.body, 800),
              url: c.html_url,
            })),
    issues: issues.map((result, i) => {
      if (result.status === "rejected") return { number: issueNumbers[i], unavailable: true };
      const issue = result.value.data;
      return {
        number: issue.number,
        title: issue.title,
        url: issue.html_url,
        state: issue.state,
        author: issue.user?.login,
        description: cut(issue.body, 1500),
      };
    }),
  };
}

export async function lineEvidence(env: Env, ctx: Ctx, { targets, start, end }: LineQuery) {
  const { gh, owner, repo } = ctx;
  let target = targets[0];
  let blamed;
  for (const [i, candidate] of targets.entries()) {
    target = candidate;
    try {
      blamed = await blame(ctx, candidate.ref, candidate.path);
      break;
    } catch (error) {
      if ((error as { status?: number }).status !== 404 || i === targets.length - 1) throw error;
    }
  }
  const { ref, path } = target;
  const { oid, ranges } = blamed!;

  // A missing file can also come back as an empty blame; reading it tells the two apart.
  const source = await fileAt(ctx, path, oid);
  const total = ranges.reduce((max, r) => Math.max(max, r.endingLine), 0);
  if (!total) throw invalid(`GitHub has no blame for ${path}; it may be empty or binary.`);
  if (end > total) throw invalid(`${path} has ${total} lines.`);

  const first = Math.max(1, start - CONTEXT_LINES);
  const code = source
    .slice(first - 1, end + CONTEXT_LINES)
    .map((line, i) => {
      const n = first + i;
      return `${n >= start && n <= end ? ">" : " "} ${n}| ${cut(line, 300)}`;
    })
    .join("\n");

  const owners = new Map<string, { commit: BlameCommit; lines: string[] }>();
  for (const range of ranges) {
    const from = Math.max(range.startingLine, start);
    const to = Math.min(range.endingLine, end);
    if (from > to) continue;
    const entry = owners.get(range.commit.oid) ?? { commit: range.commit, lines: [] };
    entry.lines.push(from === to ? `${from}` : `${from}-${to}`);
    owners.set(range.commit.oid, entry);
  }
  const blameCommits = [...owners.values()].sort(
    (a, b) => Date.parse(b.commit.committedDate) - Date.parse(a.commit.committedDate),
  );
  const history = blameCommits.slice(0, MAX_BLAME_COMMITS);

  const { changes, scanned } = await evolution(ctx, path, oid, source.slice(start - 1, end));

  // Blame names the pull requests of its own commits; earlier changes have to be looked up.
  const pulls = new Map<number, Pull>();
  const numbersBySha = new Map<string, number[]>();
  const link = (sha: string, found: Pull[]) => {
    numbersBySha.set(sha, found.map((p) => p.number));
    for (const pull of found) if (!pulls.has(pull.number)) pulls.set(pull.number, pull);
  };
  for (const { commit } of history) link(commit.oid, commit.associatedPullRequests.nodes);
  const earlier = changes.filter((c) => !numbersBySha.has(c.sha));
  const found = await Promise.allSettled(
    earlier.map((c) => gh.rest.repos.listPullRequestsAssociatedWithCommit({ owner, repo, commit_sha: c.sha })),
  );
  found.forEach((result, i) => {
    if (result.status !== "fulfilled") return;
    link(
      earlier[i].sha,
      result.value.data.slice(0, 2).map((p) => ({
        number: p.number,
        title: p.title,
        url: p.html_url,
        body: p.body,
        headRefName: p.head.ref,
        state: p.state,
        mergedAt: p.merged_at,
      })),
    );
  });

  const chosen = [...pulls.values()].slice(0, MAX_PRS);
  const [details, keys] = await Promise.all([
    Promise.all(chosen.map((pull) => pullDetails(ctx, path, pull))),
    storedKeys(env, ctx, chosen.map((p) => p.number)),
  ]);

  return {
    kind: "lines",
    path,
    ref,
    commit: oid,
    lines: { start, end },
    code: cut(code, 16000),
    history: history.map(({ commit, lines }) => ({
      sha: commit.oid.slice(0, 7),
      author: commit.author?.user?.login ?? commit.author?.name,
      date: commit.committedDate,
      message: cut(commit.message, 500),
      url: commit.url,
      lines,
      pull_requests: numbersBySha.get(commit.oid) ?? [],
    })),
    ...(blameCommits.length > history.length && { more_blame_commits: blameCommits.length - history.length }),
    changes: changes.map((c) => ({ ...c, sha: c.sha.slice(0, 7), pull_requests: numbersBySha.get(c.sha) ?? [] })),
    changes_scanned: scanned,
    pull_requests: details.map((pull) => ({
      ...pull,
      jira_keys: keys.filter((k) => k.number === pull.number).map((k) => k.jira_key),
    })),
  };
}
