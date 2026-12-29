import { JiraError, type JiraConnection } from "./jira-oauth";

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n…[truncated]` : text);

async function get<T>(jira: JiraConnection, path: string, params: Record<string, string> = {}): Promise<T> {
	const url = `https://api.atlassian.com/ex/jira/${jira.cloudId}/rest/api/3${path}?${new URLSearchParams(params)}`;
	const response = await fetch(url, {
		headers: { Authorization: `Bearer ${jira.accessToken}`, Accept: "application/json" },
	});
	if (!response.ok) {
		const message =
			response.status === 404
				? "Jira item not found, or your account can't see it."
				: response.status === 400
					? "Jira rejected the query. Check the JQL."
					: `Jira request failed (${response.status}).`;
		throw new JiraError(message, response.status);
	}
	return response.json<T>();
}

/** Reads a startAt-paginated list, up to `pages` pages. */
async function paged<T>(jira: JiraConnection, path: string, key: string, pages: number) {
	const items: T[] = [];
	for (let page = 0; page < pages; page++) {
		const data = await get<Record<string, unknown>>(jira, path, { startAt: String(items.length), maxResults: "100" });
		const batch = data[key] as T[];
		items.push(...batch);
		const total = data.total as number;
		if (!batch.length || items.length >= total) return { items, total };
	}
	return { items, total: undefined, truncated: true };
}

type Doc = { type?: string; text?: string; content?: Doc[]; attrs?: Record<string, unknown> };

/** Plain text of an Atlassian Document Format node. */
function adf(node: Doc): string {
	if (node.type === "text") return node.text ?? "";
	if (node.type === "hardBreak") return "\n";
	if (!node.content) return String(node.attrs?.text ?? node.attrs?.url ?? "");
	const inline = node.type === "paragraph" || node.type === "heading" || node.type === "codeBlock";
	const text = node.content.map(adf).join(inline ? "" : "\n");
	return node.type === "listItem" ? "- " + text : text;
}

const NOISE = new Set(["self", "avatarUrls", "iconUrl", "accountId", "accountType", "timeZone", "emailAddress", "thumbnail"]);

/** Strips Jira's API plumbing from any field value, so custom fields stay readable. */
export function simplify(value: unknown): unknown {
	if (typeof value === "string") return cut(value, 8000);
	if (Array.isArray(value)) return value.length ? value.map(simplify) : undefined;
	if (!value || typeof value !== "object") return value ?? undefined;
	const item = value as Record<string, any>;
	if (item.type === "doc") return cut(adf(item), 8000) || undefined;
	if (item.displayName) return item.displayName;
	// Another issue: parent, subtask or link target.
	if (item.key && item.fields)
		return `${item.key}: ${item.fields.summary ?? ""} (${item.fields.status?.name ?? "unknown"})`;
	// Named resources such as status, priority or a select option. Sprints have no `self` and keep their dates.
	if (item.self && !item.child && typeof (item.name ?? item.value) === "string") return item.name ?? item.value;
	const entries = Object.entries(item)
		.filter(([key]) => !NOISE.has(key))
		.map(([key, v]) => [key, simplify(v)])
		.filter(([, v]) => v !== undefined);
	return entries.length ? Object.fromEntries(entries) : undefined;
}

type RawIssue = {
	key: string;
	fields: Record<string, any>;
	names?: Record<string, string>;
	changelog?: { total?: number; histories?: any[] };
};

/** An issue's own fields and links. Comments and work logs are read as lists. */
function overview(issue: RawIssue) {
	const { comment: _comment, worklog: _worklog, issuelinks, ...rest } = issue.fields;
	const fields: Record<string, unknown> = {};
	for (const [id, raw] of Object.entries(rest)) {
		const value = simplify(raw);
		if (value !== undefined) fields[issue.names?.[id] ?? id] = value;
	}
	return {
		fields,
		issue_links: (issuelinks ?? []).map((link: any) => ({
			relation: link.outwardIssue ? link.type.outward : link.type.inward,
			issue: simplify(link.outwardIssue ?? link.inwardIssue),
		})),
	};
}

const commentEntry = (c: any) => ({
	by: c.author?.displayName,
	created: c.created,
	text: cut(c.body ? adf(c.body) : "", 1500),
});

const historyEntry = (h: any) => ({
	by: h.author?.displayName,
	date: h.created,
	changes: h.items.map(
		(i: any) => `${i.field}: ${cut(i.fromString ?? "none", 200)} → ${cut(i.toString ?? "none", 200)}`,
	),
});

/**
 * An issue with its comments and history from a single request, for when several are loaded
 * at once. Holds what Jira returns with the issue; no work logs or remote links.
 */
export async function getJiraIssueBrief(jira: JiraConnection, key: string) {
	const issue = await get<RawIssue>(jira, "/issue/" + encodeURIComponent(key), {
		fields: "*all",
		expand: "names,changelog",
	});
	const list = (items: any[] = [], total: number | undefined, map: (item: any) => unknown) => ({
		items: items.map(map),
		...((total ?? 0) > items.length && { truncated: true }),
	});
	return {
		key: issue.key,
		url: `${jira.siteUrl}/browse/${issue.key}`,
		...overview(issue),
		comments: list(issue.fields.comment?.comments, issue.fields.comment?.total, commentEntry),
		history: list(issue.changelog?.histories, issue.changelog?.total, historyEntry),
	};
}

/**
 * One issue with every field (custom fields under their display names), comments, history,
 * work logs and remote links. `pages` bounds each list at 100 entries per page.
 */
export async function getJiraIssue(jira: JiraConnection, key: string, pages = 3) {
	const path = "/issue/" + encodeURIComponent(key);
	const issue = await get<RawIssue>(jira, path, { fields: "*all", expand: "names" });
	const [comments, history, worklogs, links] = await Promise.allSettled([
		paged<any>(jira, path + "/comment", "comments", pages),
		paged<any>(jira, path + "/changelog", "values", pages),
		paged<any>(jira, path + "/worklog", "worklogs", 1),
		get<any[]>(jira, path + "/remotelink"),
	]);

	const { fields, issue_links } = overview(issue);

	const unavailable: string[] = [];
	const list = <T>(name: string, result: PromiseSettledResult<T>, map: (value: T) => unknown) => {
		if (result.status === "fulfilled") return map(result.value);
		unavailable.push(name);
		return undefined;
	};
	type Page = Awaited<ReturnType<typeof paged<any>>>;
	const entries = (name: string, result: PromiseSettledResult<Page>, map: (item: any) => unknown) =>
		list(name, result, (page) => ({ items: page.items.map(map), ...(page.truncated && { truncated: true }) }));

	return {
		key: issue.key,
		url: `${jira.siteUrl}/browse/${issue.key}`,
		fields,
		issue_links,
		comments: entries("comments", comments, commentEntry),
		history: entries("history", history, historyEntry),
		work_logs: entries("work logs", worklogs, (w) => ({
			by: w.author?.displayName,
			started: w.started,
			time_spent: w.timeSpent,
			comment: w.comment ? cut(adf(w.comment), 500) : undefined,
		})),
		remote_links: list("remote links", links, (all) =>
			all.map((l) => ({ title: l.object?.title, url: l.object?.url })),
		),
		...(unavailable.length && { unavailable }),
	};
}

/** Issues matching a bounded JQL query, one page at a time. */
export async function searchJira(jira: JiraConnection, jql: string, pageToken?: string, maxResults = 50) {
	const data = await get<{ issues: RawIssue[]; nextPageToken?: string }>(jira, "/search/jql", {
		jql,
		maxResults: String(maxResults),
		fields: "summary,status,issuetype,priority,assignee,reporter,parent,labels,created,updated,resolution",
		...(pageToken && { nextPageToken: pageToken }),
	});
	return {
		issues: data.issues.map((issue) => ({
			key: issue.key,
			url: `${jira.siteUrl}/browse/${issue.key}`,
			...(simplify(issue.fields) as Record<string, unknown> | undefined),
		})),
		next_page_token: data.nextPageToken,
	};
}

/** Every project the user can see, up to `pages` pages of 100. */
export async function listJiraProjects(jira: JiraConnection, pages = 10) {
	const page = await paged<any>(jira, "/project/search", "values", pages);
	return {
		projects: page.items.map((p) => ({ key: p.key as string, name: p.name as string, type: p.projectTypeKey })),
		...(page.truncated && { truncated: true }),
	};
}

// Jira refuses a query with no filter.
export const recentJql = "updated >= -3650d ORDER BY updated DESC";

export const textJql = (text: string) => `text ~ "${text.replace(/["\\]/g, " ")}" ORDER BY updated DESC`;
