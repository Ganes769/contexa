import { JiraError } from "./connectors/jira/jira-oauth";
import { gatherEvidence } from "./github";

const localCallback = "http://localhost:8787/auth/github/callback";
// The web app's Vite dev server. Cookies ignore the port, so it sees the session set here.
const localWebApp = "http://localhost:5173";
const loginCookie = "contexa_login";
const sessionCookie = "contexa_session";
const encoder = new TextEncoder();

function encode(bytes: Uint8Array) {
	return btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

export function randomToken() {
	return encode(crypto.getRandomValues(new Uint8Array(32)));
}

export async function digest(value: string) {
	return encode(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}

export function cookie(request: Request, name: string) {
	if (new URL(request.url).protocol === "https:") name = "__Host-" + name;
	return request.headers
		.get("Cookie")
		?.split(/;\s*/)
		.find((part) => part.startsWith(name + "="))
		?.slice(name.length + 1);
}

export function setCookie(name: string, value: string, age: number, secure: boolean) {
	return `${secure ? "__Host-" : ""}${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? "; Secure" : ""}`;
}

export function reply(body: unknown, status = 200, headers?: HeadersInit) {
	const response = Response.json(body, { status, headers });
	response.headers.set("Cache-Control", "no-store");
	response.headers.set("Referrer-Policy", "no-referrer");
	return response;
}

export type GitHubToken =
	| { ok: true; access_token: string; expires_in?: number; refresh_token?: string; refresh_token_expires_in?: number }
	| { ok: false; status?: number; code: string; detail: string };

/**
 * Calls GitHub's token endpoint with the App's client credentials: a code exchange
 * (`code`, `redirect_uri`, `code_verifier`) or a refresh (`grant_type`, `refresh_token`).
 * A failure carries `status` when GitHub answered with an HTTP error, otherwise GitHub's
 * own OAuth error code and description.
 */
export async function requestGitHubToken(env: Env, params: Record<string, string>): Promise<GitHubToken> {
	const response = await fetch("https://github.com/login/oauth/access_token", {
		method: "POST",
		headers: { Accept: "application/json" },
		body: new URLSearchParams({
			client_id: env.GITHUB_CLIENT_ID,
			client_secret: env.GITHUB_CLIENT_SECRET,
			...params,
		}),
	});
	if (!response.ok)
		return { ok: false, status: response.status, code: "http_" + response.status, detail: "GitHub token exchange failed." };
	const token = await response.json<{
		access_token?: string;
		expires_in?: number;
		refresh_token?: string;
		refresh_token_expires_in?: number;
		error?: string;
		error_description?: string;
	}>();
	if (!token.access_token) {
		const code = (token.error ?? "no_access_token").slice(0, 64);
		return { ok: false, code, detail: (token.error_description ?? code).slice(0, 200) };
	}
	return {
		ok: true,
		access_token: token.access_token,
		expires_in: token.expires_in,
		refresh_token: token.refresh_token,
		refresh_token_expires_in: token.refresh_token_expires_in,
	};
}

/** The signed-in GitHub user for a user token, or null when GitHub won't say. */
export async function fetchGitHubUser(token: string) {
	const profile = await fetch("https://api.github.com/user", {
		headers: {
			Authorization: `Bearer ${token}`,
			"User-Agent": "contexa",
			Accept: "application/vnd.github+json",
		},
	});
	if (!profile.ok) return null;
	const { id, login } = await profile.json<{ id: number; login: string }>();
	return { id, login };
}

/** The website sign-in this browser has, if any: its session cookie, looked up in D1. */
export async function webSession(request: Request, env: Env) {
	const session = cookie(request, sessionCookie);
	if (!session) return null;
	return env.contexa_db
		.prepare(
			"SELECT github_id, login, access_token, expires_at FROM github_sessions WHERE session_hash = ? AND expires_at > unixepoch()",
		)
		.bind(await digest(session))
		.first<{ github_id: number; login: string; access_token: string; expires_at: number }>();
}

function restartLogin(request: Request, callback: URL, code: string) {
	const start = new URL("/auth/github", callback).href;
	const message = "This sign-in attempt is no longer active.";
	if (!request.headers.get("Accept")?.includes("text/html"))
		return reply({ error: message, code, sign_in_url: start }, 400);
	return new Response(
		`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Restart Contexa sign-in</title><main><h1>Sign in again</h1><p>${message}</p>
<a href="${start}">Start a fresh GitHub sign-in</a></main></html>`,
		{ status: 400, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } },
	);
}

async function finishLogin(request: Request, env: Env, callback: URL) {
	const secure = callback.protocol === "https:";
	const query = new URL(request.url).searchParams;
	const [state, verifier] = (cookie(request, loginCookie) ?? "").split(".");
	const clear = { "Set-Cookie": setCookie(loginCookie, "", 0, secure) };
	// A callback from an older tab must never clear the current attempt's cookie.
	if (!state || !verifier) return restartLogin(request, callback, "no_login_cookie");
	if (state !== query.get("state")) return restartLogin(request, callback, "state_mismatch");
	const githubError = query.get("error");
	if (githubError) {
		const detail = (query.get("error_description") ?? githubError).slice(0, 200);
		return reply({ error: "GitHub refused sign-in: " + detail, code: githubError.slice(0, 64) }, 400, clear);
	}
	if (!query.get("code")) return restartLogin(request, callback, "state_mismatch");

	const token = await requestGitHubToken(env, {
		code: query.get("code")!,
		redirect_uri: callback.href,
		code_verifier: verifier,
	});
	if (!token.ok) {
		if (token.status) return reply({ error: "GitHub token exchange failed." }, 502, clear);
		return reply({ error: "GitHub declined sign-in: " + token.detail, code: token.code }, 401, clear);
	}

	const user = await fetchGitHubUser(token.access_token);
	if (!user) return reply({ error: "Could not verify GitHub identity." }, 502, clear);
	const { id, login } = user;
	const age = Math.min(token.expires_in ?? 28800, 28800);
	const session = randomToken();
	const db = env.contexa_db;
	await db.batch([
		db
			.prepare(
				"DELETE FROM github_sessions WHERE expires_at <= unixepoch() OR session_hash = ?",
			)
			.bind(await digest(cookie(request, sessionCookie) ?? "")),
		db
			.prepare(
				"INSERT INTO github_sessions (session_hash, github_id, login, access_token, expires_at) VALUES (?, ?, ?, ?, unixepoch() + ?)",
			)
			.bind(await digest(session), id, login, token.access_token, age),
	]);
	const home =
		callback.href === localCallback
			? localWebApp + "/dashboard"
			: callback.origin === "https://contexa-web-alpha.vercel.app"
				? callback.origin + "/dashboard"
				: "/auth/session";
	const response = reply(null, 303, { ...clear, Location: home });
	response.headers.append("Set-Cookie", setCookie(sessionCookie, session, age, secure));
	return response;
}

export async function handleWebRequest(request: Request, env: Env) {
	const url = new URL(request.url);
	const path = url.pathname;
	const callback = new URL(url.origin === new URL(localCallback).origin ? localCallback : env.GITHUB_CALLBACK_URL);
	if (
		(url.origin !== callback.origin && url.origin !== "https://contexa.ganesh-mcp.workers.dev") ||
		(callback.protocol !== "https:" && callback.href !== localCallback)
	) {
		return reply({ error: "Configure GITHUB_CALLBACK_URL for this origin." }, 503);
	}
	const method = path === "/auth/logout" ? "POST" : "GET";
	if (request.method !== method)
		return reply({ error: "Method not allowed" }, 405, { Allow: method });
	const secure = callback.protocol === "https:";
	if (path === "/auth/github" || path === "/auth/github/callback") {
		if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET)
			return reply({ error: "Configure GitHub OAuth credentials." }, 503);
		if (path === "/auth/github/callback") return finishLogin(request, env, callback);
		const state = randomToken();
		const verifier = randomToken();
		const params = new URLSearchParams({
			client_id: env.GITHUB_CLIENT_ID,
			prompt: "select_account",
			redirect_uri: callback.href,
			state,
			code_challenge: await digest(verifier),
			code_challenge_method: "S256",
		});
		return reply(null, 302, {
			Location: "https://github.com/login/oauth/authorize?" + params,
			"Set-Cookie": setCookie(loginCookie, state + "." + verifier, 600, secure),
		});
	}

	const session = cookie(request, sessionCookie);
	if (path === "/auth/logout") {
		if (request.headers.get("Origin") !== callback.origin)
			return reply({ error: "Invalid origin." }, 403);
		if (session) {
			await env.contexa_db
				.prepare("DELETE FROM github_sessions WHERE session_hash = ?")
				.bind(await digest(session))
				.run();
		}
		const response = reply({ signedOut: true });
		response.headers.append("Set-Cookie", setCookie(sessionCookie, "", 0, secure));
		response.headers.append("Set-Cookie", setCookie(loginCookie, "", 0, secure));
		return response;
	}
	if (!session) return reply({ error: "Sign in with GitHub." }, 401);
	const hash = await digest(session);
	const row = await env.contexa_db
		.prepare(
			"SELECT github_id, login, access_token FROM github_sessions WHERE session_hash = ? AND expires_at > unixepoch()",
		)
		.bind(hash)
		.first<{ github_id: number; login: string; access_token: string }>();
	if (!row) return reply({ error: "Session expired. Sign in again." }, 401);
	if (path === "/auth/session") return reply({ id: row.github_id, login: row.login });
	const query = url.searchParams.get("query")?.trim();
	if (!query) return reply({ error: "Provide a query." }, 400);
	try {
		return reply(
			await gatherEvidence(
				env,
				query,
				url.searchParams.get("repo") ?? undefined,
				row.access_token,
				row.github_id,
			),
		);
	} catch (error) {
		const status = (error as { status?: number }).status;
		if (error instanceof JiraError) return reply({ error: error.message }, error.status ?? 400);
		if (error instanceof Error && /^Invalid (repo|lines)/.test(error.message))
			return reply({ error: error.message }, 400);
		return reply(
			{ error: "Could not read GitHub context." },
			status && [401, 403, 404].includes(status) ? status : 502,
		);
	}
}
