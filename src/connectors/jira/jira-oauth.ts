import { cookie, digest, randomToken, reply, setCookie, webSession } from "../../github-oauth";

const authorizeUrl = "https://auth.atlassian.com/authorize";
const tokenUrl = "https://auth.atlassian.com/oauth/token";
const resourcesUrl = "https://api.atlassian.com/oauth/token/accessible-resources";
const stateCookie = "contexa_jira";
// Read-only. offline_access asks for a refresh token.
const SCOPES = "read:jira-work read:jira-user offline_access";

export type JiraToken =
	| { ok: true; access_token: string; refresh_token?: string; expires_in: number }
	| { ok: false; status: number; code: string };

export type JiraConnection = { cloudId: string; siteUrl: string; accessToken: string };

/** A message that is safe to show the user. */
export class JiraError extends Error {
	constructor(
		message: string,
		public status?: number,
	) {
		super(message);
	}
}

export const jiraConfigured = (env: Env) => Boolean(env.JIRA_CLIENT_ID && env.JIRA_CLIENT_SECRET);

/** Where a user goes to link Jira: the website's origin, which holds their sign-in cookie. */
export const jiraConnectUrl = (env: Env) => new URL("/auth/jira", env.GITHUB_CALLBACK_URL).href;

/** Same shape as requestGitHubToken, but Atlassian takes a JSON body. */
export async function requestJiraToken(env: Env, params: Record<string, string>): Promise<JiraToken> {
	const response = await fetch(tokenUrl, {
		method: "POST",
		headers: { "Content-Type": "application/json", Accept: "application/json" },
		body: JSON.stringify({
			client_id: env.JIRA_CLIENT_ID,
			client_secret: env.JIRA_CLIENT_SECRET,
			...params,
		}),
	});
	const token = await response
		.json<{ access_token?: string; refresh_token?: string; expires_in?: number; error?: string }>()
		.catch(() => null);
	if (!response.ok || !token?.access_token)
		return { ok: false, status: response.status, code: String(token?.error ?? "no_token").slice(0, 64) };
	return {
		ok: true,
		access_token: token.access_token,
		refresh_token: token.refresh_token,
		expires_in: token.expires_in ?? 3600,
	};
}

/** Atlassian tokens aren't scoped to one site up front — ask which sites this token can see. */
export async function fetchAccessibleSites(accessToken: string) {
	const response = await fetch(resourcesUrl, {
		headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
	});
	if (!response.ok) return [];
	// id is the cloudId used in API URLs.
	return response.json<{ id: string; url: string; name: string; scopes: string[] }[]>();
}

type Link = { cloud_id: string; site_url: string; access_token: string; refresh_token: string; expires_at: number };

const readLink = (env: Env, githubId: number) =>
	env.contexa_db
		.prepare("SELECT cloud_id, site_url, access_token, refresh_token, expires_at FROM jira_links WHERE github_id = ?")
		.bind(githubId)
		.first<Link>();

const connection = (link: Link): JiraConnection => ({
	cloudId: link.cloud_id,
	siteUrl: link.site_url,
	accessToken: link.access_token,
});

/**
 * The Jira link of a GitHub user, with a usable access token, or null if they haven't
 * connected. Atlassian rotates refresh tokens, so every refresh stores the new one.
 */
export async function jiraConnection(env: Env, githubId: number): Promise<JiraConnection | null> {
	if (!jiraConfigured(env)) return null;
	const link = await readLink(env, githubId);
	if (!link) return null;
	if (link.expires_at - 60 > Date.now() / 1000) return connection(link);

	const token = await requestJiraToken(env, { grant_type: "refresh_token", refresh_token: link.refresh_token });
	if (!token.ok) {
		// A concurrent request may have refreshed first.
		const latest = await readLink(env, githubId);
		if (latest && latest.refresh_token !== link.refresh_token) return connection(latest);
		if (token.code !== "invalid_grant") throw new JiraError("Jira is unavailable. Try again.", token.status);
		await env.contexa_db
			.prepare("DELETE FROM jira_links WHERE github_id = ? AND refresh_token = ?")
			.bind(githubId, link.refresh_token)
			.run();
		throw new JiraError(`Jira access expired or was revoked. Reconnect at ${jiraConnectUrl(env)}`, 401);
	}
	await env.contexa_db
		.prepare(
			"UPDATE jira_links SET access_token = ?, refresh_token = ?, expires_at = unixepoch() + ? WHERE github_id = ? AND refresh_token = ?",
		)
		.bind(token.access_token, token.refresh_token ?? link.refresh_token, token.expires_in, githubId, link.refresh_token)
		.run();
	return connection({ ...link, access_token: token.access_token });
}

/** `/auth/jira*`: a signed-in website user links, checks or unlinks their Jira account. */
export async function handleJiraAuth(request: Request, env: Env) {
	const url = new URL(request.url);
	const path = url.pathname;
	const local = url.origin === "http://localhost:8787";
	// The website forwards these routes, so the public origin is the GitHub callback's.
	const origin = local ? url.origin : new URL(env.GITHUB_CALLBACK_URL).origin;
	const secure = origin.startsWith("https:");
	const redirectUri = origin + "/auth/jira/callback";
	const method = path === "/auth/jira/disconnect" ? "POST" : "GET";
	if (request.method !== method) return reply({ error: "Method not allowed" }, 405, { Allow: method });

	const session = await webSession(request, env);
	if (!session) {
		if (path === "/auth/jira") return reply(null, 302, { Location: origin + "/auth/github" });
		return reply({ error: "Sign in with GitHub." }, 401);
	}

	if (path === "/auth/jira/disconnect") {
		// The Vite dev server proxies to the Worker, so its origin is allowed locally.
		const sender = request.headers.get("Origin");
		if (sender !== origin && !(local && sender === "http://localhost:5173"))
			return reply({ error: "Invalid origin." }, 403);
		await env.contexa_db.prepare("DELETE FROM jira_links WHERE github_id = ?").bind(session.github_id).run();
		return reply({ connected: false });
	}
	if (path === "/auth/jira/status") {
		const link = await readLink(env, session.github_id);
		return reply({ configured: jiraConfigured(env), connected: Boolean(link), site_url: link?.site_url ?? null });
	}
	if (!jiraConfigured(env)) return reply({ error: "Configure Jira OAuth credentials." }, 503);

	if (path === "/auth/jira") {
		const state = randomToken();
		const params = new URLSearchParams({
			audience: "api.atlassian.com",
			client_id: env.JIRA_CLIENT_ID!,
			scope: SCOPES,
			redirect_uri: redirectUri,
			state,
			response_type: "code",
			prompt: "consent",
		});
		return reply(null, 302, {
			Location: authorizeUrl + "?" + params,
			// Bound to the GitHub account that started it.
			"Set-Cookie": setCookie(stateCookie, await digest(state + "." + session.github_id), 600, secure),
		});
	}

	const clear = { "Set-Cookie": setCookie(stateCookie, "", 0, secure) };
	const state = url.searchParams.get("state");
	// A stale or forged callback must not clear the current attempt's cookie.
	if (!state || cookie(request, stateCookie) !== (await digest(state + "." + session.github_id)))
		return reply({ error: "This Jira connection attempt is no longer active. Open /auth/jira again." }, 400);
	const code = url.searchParams.get("code");
	if (url.searchParams.get("error") || !code) return reply({ error: "Jira access was not granted." }, 400, clear);

	const token = await requestJiraToken(env, { grant_type: "authorization_code", code, redirect_uri: redirectUri });
	if (!token.ok) return reply({ error: "Jira token exchange failed.", code: token.code }, 502, clear);
	if (!token.refresh_token) return reply({ error: "Atlassian returned no refresh token." }, 502, clear);
	const site = (await fetchAccessibleSites(token.access_token)).find((s) => s.scopes.includes("read:jira-work"));
	if (!site) return reply({ error: "This Atlassian account granted no Jira site." }, 400, clear);
	await env.contexa_db
		.prepare(
			`INSERT INTO jira_links (github_id, cloud_id, site_url, access_token, refresh_token, expires_at)
       VALUES (?, ?, ?, ?, ?, unixepoch() + ?)
       ON CONFLICT (github_id) DO UPDATE SET cloud_id = excluded.cloud_id, site_url = excluded.site_url,
         access_token = excluded.access_token, refresh_token = excluded.refresh_token, expires_at = excluded.expires_at`,
		)
		.bind(session.github_id, site.id, site.url, token.access_token, token.refresh_token, token.expires_in)
		.run();
	const home = local ? "http://localhost:5173/dashboard" : origin + "/dashboard";
	return reply(null, 303, { ...clear, Location: home });
}
