import { recentJql, searchJira, textJql } from "./connectors/jira/jira-api";
import { jiraConnection, JiraError } from "./connectors/jira/jira-oauth";
import { parseJiraQuery } from "./connectors/jira/link";
import { searchGithub, type SearchKind } from "./github";
import { reply, webSession } from "./github-oauth";
import { failure } from "./tools/searchGithub";

/**
 * `GET /api/search/github` and `GET /api/search/jira`: the website's version of the
 * search_github and search_jira tools, run as the signed-in user.
 */
export async function handleSearch(request: Request, env: Env) {
  if (request.method !== "GET") return reply({ error: "Method not allowed" }, 405, { Allow: "GET" });
  const session = await webSession(request, env);
  if (!session) return reply({ error: "Sign in with GitHub." }, 401);

  const url = new URL(request.url);
  const query = url.searchParams.get("query")?.trim() ?? "";
  const pageToken = url.searchParams.get("page_token") ?? undefined;

  if (url.pathname === "/api/search/github") {
    const kind = url.searchParams.get("kind") ?? undefined;
    if (kind && !["pr", "issue", "code"].includes(kind)) return reply({ error: "Unknown kind." }, 400);
    try {
      return reply(
        await searchGithub(env, session.access_token, {
          query,
          pageToken,
          repo: url.searchParams.get("repo") ?? undefined,
          kind: kind as SearchKind | undefined,
        }),
      );
    } catch (error) {
      const status = (error as { status?: number }).status;
      return reply(
        { error: failure(error) },
        status && [401, 403, 422, 429].includes(status) ? status : status ? 502 : 400,
      );
    }
  }

  try {
    const jira = await jiraConnection(env, session.github_id);
    // Not 401: that would tell the page the GitHub sign-in ended.
    if (!jira) return reply({ error: "Jira isn't connected." }, 409);
    // A text search doesn't match issue keys, so a key is looked up as one.
    const key = parseJiraQuery(query)?.key;
    const jql = key ? `key = "${key}"` : query ? textJql(query) : recentJql;
    return reply(await searchJira(jira, jql, pageToken, 25));
  } catch (error) {
    return reply({ error: error instanceof JiraError ? error.message : "Could not reach Jira." }, 502);
  }
}
