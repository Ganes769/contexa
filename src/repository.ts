import { Octokit } from "@octokit/rest";
import { reply, webSession } from "./github-oauth";

const status = (error: unknown) => (error as { status?: number })?.status;

/** `GET /api/repository?repo=owner/name`: one repository in detail, read with the user's own GitHub token. */
export async function handleRepository(request: Request, env: Env) {
  if (request.method !== "GET") return reply({ error: "Method not allowed" }, 405, { Allow: "GET" });
  const session = await webSession(request, env);
  if (!session) return reply({ error: "Sign in with GitHub." }, 401);

  const name = new URL(request.url).searchParams.get("repo") ?? "";
  const match = name.match(/^([\w.-]+)\/([\w.-]+)$/);
  if (!match || match.slice(1).some((part) => /^\.+$/.test(part))) {
    return reply({ error: "Use the form owner/repo." }, 400);
  }
  const at = { owner: match[1], repo: match[2] };
  const gh = new Octokit({ auth: session.access_token });

  try {
    // Fails for a repository this user can't open, before anything else is read.
    const { data: repo } = await gh.rest.repos.get(at);

    // One section failing leaves the rest of the page useful; null tells the page it is unknown.
    // `empty` is the status GitHub uses to say there is nothing to list.
    const section = <T>(work: Promise<T>, empty?: number) =>
      work.catch((error) => {
        if (status(error) === 401) throw error;
        return status(error) === empty ? ([] as unknown as T) : null;
      });

    const [pulls, activity, commits, contributors, languages, releases] = await Promise.all([
      section(gh.rest.pulls.list({ ...at, state: "open", per_page: 100 }).then((r) => r.data)),
      section(
        gh.rest.issues
          .listForRepo({ ...at, state: "all", sort: "updated", direction: "desc", per_page: 30 })
          .then((r) =>
            r.data.map((item) => ({
              kind: item.pull_request ? "pull_request" : "issue",
              repo: repo.full_name,
              number: item.number,
              title: item.title,
              url: item.html_url,
              author: item.user?.login ?? null,
              state: item.pull_request?.merged_at ? "merged" : item.state,
              updated_at: item.updated_at,
            })),
          ),
        410, // Issues are turned off.
      ),
      section(
        gh.rest.repos.listCommits({ ...at, per_page: 15 }).then((r) =>
          r.data.map((c) => ({
            sha: c.sha.slice(0, 7),
            url: c.html_url,
            message: c.commit.message.split("\n")[0].slice(0, 200),
            author: c.author?.login ?? c.commit.author?.name ?? null,
            date: c.commit.author?.date ?? null,
          })),
        ),
        409, // The repository has no commits yet.
      ),
      section(
        gh.rest.repos.listContributors({ ...at, per_page: 8 }).then((r) =>
          // An empty repository answers 204 with no body.
          (Array.isArray(r.data) ? r.data : []).map((c) => ({
            login: c.login ?? "unknown",
            url: c.html_url ?? null,
            commits: c.contributions,
          })),
        ),
      ),
      section(
        gh.rest.repos.listLanguages(at).then((r) =>
          Object.entries(r.data).map(([language, bytes]) => ({ name: language, bytes: bytes as number })),
        ),
      ),
      section(
        gh.rest.repos.listReleases({ ...at, per_page: 3 }).then((r) =>
          r.data.map((release) => ({
            name: release.name || release.tag_name,
            url: release.html_url,
            published_at: release.published_at,
          })),
        ),
      ),
    ]);

    // GitHub counts pull requests as open issues. At 100 the pull request list is cut off,
    // so neither exact number is known.
    const exact = pulls !== null && pulls.length < 100;
    return reply({
      name: repo.full_name,
      url: repo.html_url,
      private: repo.private,
      archived: repo.archived,
      description: repo.description,
      homepage: repo.homepage || null,
      default_branch: repo.default_branch,
      license: repo.license?.name ?? null,
      stars: repo.stargazers_count,
      forks: repo.forks_count,
      created_at: repo.created_at,
      pushed_at: repo.pushed_at,
      open: {
        pulls: pulls === null ? null : pulls.length,
        issues: exact ? Math.max(0, repo.open_issues_count - pulls.length) : null,
      },
      activity,
      commits,
      contributors,
      languages,
      releases,
    });
  } catch (error) {
    const code = status(error);
    if (code === 401) return reply({ error: "GitHub access ended. Sign in again." }, 401);
    if (code === 403 || code === 404) return reply({ error: "Repository not available." }, code);
    console.error("Could not read repository", { status: code });
    return reply({ error: "Could not read GitHub." }, 502);
  }
}
