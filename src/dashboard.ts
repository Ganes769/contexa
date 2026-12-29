import { Octokit } from "@octokit/rest";
import { jiraConfigured } from "./connectors/jira/jira-oauth";
import { reply, webSession } from "./github-oauth";
import { connectedClients } from "./mcp-oauth";

const MAX_INSTALLATIONS = 5;
/** Repositories checked for recent activity, most recently pushed first. One GitHub request each. */
const ACTIVE_REPOSITORIES = 6;
const MAX_ACTIVITY = 30;

const status = (error: unknown) => (error as { status?: number })?.status;

/** Repositories where the GitHub App is installed and the signed-in user has access. */
async function repositories(gh: Octokit) {
  const { data } = await gh.rest.apps.listInstallationsForAuthenticatedUser({ per_page: MAX_INSTALLATIONS });
  const pages = await Promise.all(
    data.installations.map(({ id }) =>
      gh.rest.apps.listInstallationReposForAuthenticatedUser({ installation_id: id, per_page: 100 }),
    ),
  );
  return {
    total: pages.reduce((sum, page) => sum + page.data.total_count, 0),
    manage_url: data.installations[0]?.html_url ?? null,
    items: pages
      .flatMap((page, i) => {
        // `pages` follows `data.installations`, so each repository keeps the account it came from.
        const account = data.installations[i].account;
        const org =
          account && "type" in account && account.type === "Organization"
            ? { id: account.id, name: account.login }
            : null;
        return page.data.repositories.map((repo) => ({
          name: repo.full_name,
          url: repo.html_url,
          private: repo.private,
          language: repo.language ?? null,
          open: repo.open_issues_count,
          pushed_at: repo.pushed_at ?? null,
          source: org ? "org" : "personal",
          org,
        }));
      })
      .sort((a, b) => (b.pushed_at ?? "").localeCompare(a.pushed_at ?? "")),
  };
}

/** Pull requests and issues updated most recently in one repository. */
async function recent(gh: Octokit, name: string) {
  const [owner, repo] = name.split("/");
  const { data } = await gh.rest.issues.listForRepo({
    owner,
    repo,
    state: "all",
    sort: "updated",
    direction: "desc",
    per_page: 15,
  });
  return data.map((item) => ({
    kind: item.pull_request ? "pull_request" : "issue",
    repo: name,
    number: item.number,
    title: item.title,
    url: item.html_url,
    author: item.user?.login ?? null,
    state: item.pull_request?.merged_at ? "merged" : item.state,
    updated_at: item.updated_at,
  }));
}

/** Whether this user linked Jira; null if that can't be read. */
async function jiraStatus(env: Env, githubId: number) {
  if (!jiraConfigured(env)) return { configured: false, connected: false, site_url: null };
  return env.contexa_db
    .prepare("SELECT site_url FROM jira_links WHERE github_id = ?")
    .bind(githubId)
    .first<{ site_url: string }>()
    .then((link) => ({ configured: true, connected: Boolean(link), site_url: link?.site_url ?? null }))
    .catch(() => null);
}

/** `GET /api/dashboard`: what the website shows a signed-in user, read with their own GitHub token. */
export async function handleDashboard(request: Request, env: Env) {
  if (request.method !== "GET") return reply({ error: "Method not allowed" }, 405, { Allow: "GET" });
  const session = await webSession(request, env);
  if (!session) return reply({ error: "Sign in with GitHub." }, 401);

  const gh = new Octokit({ auth: session.access_token });
  try {
    const [repos, clients] = await Promise.all([
      repositories(gh),
      // The rest of the page is still useful without this list; null tells the page it is unknown.
      connectedClients(env, String(session.github_id)).catch(() => null),
    ]);
    const active = repos.items.slice(0, ACTIVE_REPOSITORIES).map((repo) => repo.name);
    const results = await Promise.allSettled(active.map((name) => recent(gh, name)));
    return reply({
      repositories: repos,
      activity: {
        items: results
          .flatMap((result) => (result.status === "fulfilled" ? result.value : []))
          .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
          .slice(0, MAX_ACTIVITY),
        // 410: issues are turned off in that repository, so nothing is missing.
        unavailable: active.filter((_, i) => {
          const result = results[i];
          return result.status === "rejected" && status(result.reason) !== 410;
        }),
      },
      clients,
      jira: await jiraStatus(env, session.github_id),
    });
  } catch (error) {
    // GitHub no longer accepts the token: the user revoked the App or the token expired.
    if (status(error) === 401) return reply({ error: "GitHub access ended. Sign in again." }, 401);
    console.error("Dashboard could not read GitHub", { status: status(error) });
    return reply({ error: "Could not read GitHub." }, 502);
  }
}
