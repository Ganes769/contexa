import type { Octokit } from "@octokit/rest";
import { getJiraIssue, listJiraProjects, searchJira, textJql } from "./jira-api";
import { jiraConfigured, jiraConnection, jiraConnectUrl, JiraError, type JiraConnection } from "./jira-oauth";

/** How many referenced issues are loaded alongside GitHub evidence. */
const MAX_LINKED = 3;

const cut = (text: string | null | undefined, max: number) => (text ?? "").slice(0, max);

/** An issue key (`ABC-123`, `jira abc-123`) or a Jira link; null for anything else. */
export function parseJiraQuery(query: string) {
	const q = query.trim();
	const link = q.match(/^(https:\/\/[\w-]+\.atlassian\.net)\/\S*?(?:\/browse\/|[?&]selectedIssue=)([A-Za-z][A-Za-z0-9_]+-\d+)/);
	if (link) return { key: link[2].toUpperCase(), site: link[1] };
	const prefixed = q.match(/^jira[\s:]+([A-Za-z][A-Za-z0-9_]+-\d+)$/i);
	const key = prefixed?.[1] ?? q.match(/^[A-Z][A-Z0-9_]+-\d+$/)?.[0];
	return key ? { key: key.toUpperCase(), site: undefined } : null;
}

/** Every distinct string shaped like an issue key, in order of appearance. */
function candidateKeys(texts: unknown[]) {
	// Case-insensitive because branch names are often lowercase; checked against real projects later.
	const found = texts.flatMap((t) => (typeof t === "string" ? (t.match(/\b[A-Za-z][A-Za-z0-9_]{1,9}-\d+\b/g) ?? []) : []));
	return [...new Set(found.map((k) => k.toUpperCase()))];
}

/** The text of a piece of GitHub evidence where people write issue keys. */
function evidenceTexts(evidence: any): unknown[] {
	const prs = evidence.pull_requests ?? [];
	return [
		evidence.branch,
		evidence.title,
		evidence.description,
		...(evidence.commits ?? []).map((c: any) => c.message),
		...(evidence.history ?? []).map((c: any) => c.message),
		...prs.flatMap((p: any) => [p.title, p.description]),
		...(evidence.discussion ?? []).map((c: any) => c.text),
	];
}

async function issuesFor(jira: JiraConnection, keys: string[]) {
	const results = await Promise.allSettled(keys.map((key) => getJiraIssue(jira, key, 1)));
	return results.map((result, i) =>
		result.status === "fulfilled" ? result.value : { key: keys[i], error: (result.reason as Error).message },
	);
}

/**
 * The Jira side of GitHub evidence: the issues it mentions, plus matching issues for a topic.
 * Undefined when there is nothing to add. Jira trouble never hides the GitHub evidence.
 */
export async function jiraForEvidence(env: Env, githubId: number, evidence: unknown) {
	if (!jiraConfigured(env)) return undefined;
	const { kind, query } = evidence as { kind?: string; query?: string };
	const candidates = candidateKeys(evidenceTexts(evidence));
	try {
		const jira = await jiraConnection(env, githubId);
		if (!jira)
			return candidates.length
				? { connected: false, possible_keys: candidates.slice(0, 10), connect_url: jiraConnectUrl(env) }
				: undefined;
		let keys: string[] = [];
		if (candidates.length) {
			const projects = new Set((await listJiraProjects(jira)).projects.map((p) => p.key));
			keys = candidates.filter((k) => projects.has(k.slice(0, k.lastIndexOf("-"))));
		}
		const matches = kind === "topic" && query ? (await searchJira(jira, textJql(query), undefined, 10)).issues : [];
		if (!keys.length && !matches.length) return undefined;
		return {
			issues: await issuesFor(jira, keys.slice(0, MAX_LINKED)),
			...(keys.length > MAX_LINKED && { more_keys: keys.slice(MAX_LINKED) }),
			...(matches.length && { matching_issues: matches }),
		};
	} catch (error) {
		return { error: error instanceof JiraError ? error.message : "Could not reach Jira." };
	}
}

/**
 * A Jira issue with the pull requests, issues and commits on GitHub that mention it, in
 * `scope` (`repo:owner/name` or `user:owner`).
 */
export async function jiraIssueEvidence(
	env: Env,
	gh: Octokit,
	githubId: number,
	subject: { key: string; site?: string },
	scope: string,
) {
	const { key } = subject;
	async function jiraSide() {
		const jira = await jiraConnection(env, githubId);
		if (!jira) return { connected: false, connect_url: jiraConnectUrl(env) };
		if (subject.site && subject.site.toLowerCase() !== jira.siteUrl.toLowerCase())
			throw new JiraError(`That link is for ${subject.site}, but you connected ${jira.siteUrl}.`);
		return getJiraIssue(jira, key);
	}
	const search = (kind: "pr" | "issue") =>
		gh.rest.search
			.issuesAndPullRequests({ q: `"${key}" ${scope} is:${kind}`, per_page: 20 })
			.then(({ data }) =>
				data.items.map((item) => ({
					number: item.number,
					title: item.title,
					url: item.html_url,
					state: item.pull_request?.merged_at ? "merged" : item.state,
					author: item.user?.login,
					description: cut(item.body, 1500),
				})),
			);
	const [jira, pulls, issues, commits] = await Promise.allSettled([
		jiraSide(),
		search("pr"),
		search("issue"),
		gh.rest.search.commits({ q: `"${key}" ${scope}`, per_page: 20 }).then(({ data }) =>
			data.items.map((c) => ({
				sha: c.sha.slice(0, 7),
				repo: c.repository.full_name,
				url: c.html_url,
				message: cut(c.commit.message, 500),
				date: c.commit.author?.date,
			})),
		),
	]);
	const found = <T>(result: PromiseSettledResult<T>) =>
		result.status === "fulfilled" ? result.value : { error: "Could not search GitHub." };
	if (jira.status === "rejected" && pulls.status === "rejected") throw jira.reason;
	return {
		kind: "jira_issue",
		key,
		jira: jira.status === "fulfilled" ? jira.value : { error: (jira.reason as Error).message },
		github: { searched: scope, pull_requests: found(pulls), issues: found(issues), commits: found(commits) },
	};
}
