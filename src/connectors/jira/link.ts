import type { Octokit } from "@octokit/rest";
import { findBranches } from "./branches";
import { getJiraIssue, getJiraIssueBrief, listJiraProjects, searchJira, textJql } from "./jira-api";
import { jiraConfigured, jiraConnection, jiraConnectUrl, JiraError, type JiraConnection } from "./jira-oauth";

/** How many referenced issues are loaded alongside GitHub evidence. */
const MAX_LINKED = 3;
/** A question about lines follows several changes, so more issues are worth loading. */
const MAX_LINKED_LINES = 5;
/** 100 projects a page; bounds the requests made for a question about lines. */
const LINE_PROJECT_PAGES = 5;

const cut = (text: string | null | undefined, max: number) => (text ?? "").slice(0, max);

/** Jira keys have no leading zeros, but people write `PAY-01`. */
const canonical = (key: string) => key.toUpperCase().replace(/-0+(?=\d)/, "-");

/**
 * An issue key (`ABC-123`, `ABC-123 Title of the ticket`, `jira abc-123`) or a Jira link;
 * null for anything else. `written` is the key as typed, when that differs.
 */
export function parseJiraQuery(query: string) {
	const q = query.trim();
	const link = q.match(/^(https:\/\/[\w-]+\.atlassian\.net)\/\S*?(?:\/browse\/|[?&]selectedIssue=)([A-Za-z][A-Za-z0-9_]+-\d+)/);
	const prefixed = q.match(/^jira[\s:]+([A-Za-z][A-Za-z0-9_]+-\d+)(?![\w.-])/i);
	// A bare key must be uppercase. UTF-8, SHA-256 and the like are topics.
	const bare = q.match(/^(?!(?:UTF|SHA|ISO|RFC)-)[A-Z][A-Z0-9_]+-\d+(?=$|[\s:])/);
	const found = link?.[2] ?? prefixed?.[1] ?? bare?.[0];
	if (!found) return null;
	const written = found.toUpperCase();
	const key = canonical(written);
	return { key, site: link?.[1], ...(written !== key && { written }) };
}

/** Every distinct string shaped like an issue key, in order of appearance. */
export function candidateKeys(texts: unknown[]) {
	// Case-insensitive because branch names are often lowercase; checked against real projects later.
	const found = texts.flatMap((t) => (typeof t === "string" ? (t.match(/\b[A-Za-z][A-Za-z0-9_]{1,9}-\d+\b/g) ?? []) : []));
	return [...new Set(found.map(canonical))];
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
		...(evidence.changes ?? []).map((c: any) => c.message),
		...prs.flatMap((p: any) => [p.title, p.description, p.branch, ...(p.jira_keys ?? [])]),
		...(evidence.discussion ?? []).map((c: any) => c.text),
	];
}

async function issuesFor(jira: JiraConnection, keys: string[], load: (key: string) => Promise<unknown>) {
	const results = await Promise.allSettled(keys.map(load));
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
		const lines = kind === "lines";
		const max = lines ? MAX_LINKED_LINES : MAX_LINKED;
		let keys: string[] = [];
		if (candidates.length) {
			const projects = new Set(
				(await listJiraProjects(jira, lines ? LINE_PROJECT_PAGES : undefined)).projects.map((p) => p.key),
			);
			keys = candidates.filter((k) => projects.has(k.slice(0, k.lastIndexOf("-"))));
		}
		const matches = kind === "topic" && query ? (await searchJira(jira, textJql(query), undefined, 10)).issues : [];
		if (!keys.length && !matches.length) return undefined;
		return {
			issues: await issuesFor(jira, keys.slice(0, max), (key) =>
				lines ? getJiraIssueBrief(jira, key) : getJiraIssue(jira, key, 1),
			),
			...(keys.length > max && { more_keys: keys.slice(max) }),
			...(matches.length && { matching_issues: matches }),
		};
	} catch (error) {
		return { error: error instanceof JiraError ? error.message : "Could not reach Jira." };
	}
}

/**
 * A Jira issue with the branches named after it and the pull requests, issues and commits
 * that mention it. Without a named repository, looks across the owner's repositories.
 */
export async function jiraIssueEvidence(
	env: Env,
	gh: Octokit,
	githubId: number,
	subject: { key: string; site?: string; written?: string },
	{ owner, repo, named }: { owner: string; repo: string; named: boolean },
) {
	const { key, written } = subject;
	const spellings = written ? [key, written] : [key];
	const scope = named ? `repo:${owner}/${repo}` : `user:${owner}`;
	/** One search per spelling of the key, without duplicate results. */
	const each = async <T extends { url: string }>(find: (term: string) => Promise<T[]>) => {
		const all = (await Promise.all(spellings.map(find))).flat();
		return [...new Map(all.map((item) => [item.url, item])).values()];
	};
	async function jiraSide() {
		const jira = await jiraConnection(env, githubId);
		if (!jira) return { connected: false, connect_url: jiraConnectUrl(env) };
		if (subject.site && subject.site.toLowerCase() !== jira.siteUrl.toLowerCase())
			throw new JiraError(`That link is for ${subject.site}, but you connected ${jira.siteUrl}.`);
		return getJiraIssue(jira, key);
	}
	const search = (kind: "pr" | "issue", term: string) =>
		gh.rest.search
			.issuesAndPullRequests({ q: `"${term}" ${scope} is:${kind}`, per_page: 20 })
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
	const commitsFor = (term: string) =>
		gh.rest.search.commits({ q: `"${term}" ${scope}`, per_page: 20 }).then(({ data }) =>
			data.items.map((c) => ({
				sha: c.sha.slice(0, 7),
				repo: c.repository.full_name,
				url: c.html_url,
				message: cut(c.commit.message, 500),
				date: c.commit.author?.date,
			})),
		);
	const [jira, branches, pulls, issues, commits] = await Promise.allSettled([
		jiraSide(),
		findBranches(gh, key, owner, repo, !named),
		each((term) => search("pr", term)),
		each((term) => search("issue", term)),
		each(commitsFor),
	]);
	const found = <T>(result: PromiseSettledResult<T>) =>
		result.status === "fulfilled" ? result.value : { error: "Could not search GitHub." };
	if (jira.status === "rejected" && pulls.status === "rejected") throw jira.reason;
	return {
		kind: "jira_issue",
		key,
		jira: jira.status === "fulfilled" ? jira.value : { error: (jira.reason as Error).message },
		github: { searched: scope, branches: found(branches), pull_requests: found(pulls), issues: found(issues), commits: found(commits) },
	};
}
