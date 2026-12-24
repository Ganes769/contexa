import { gatherEvidence } from "./github";

const localCallback = "http://localhost:8787/auth/github/callback";
const loginCookie = "contexa_login";
const sessionCookie = "contexa_session";
const encoder = new TextEncoder();

function encode(bytes: Uint8Array) {
	return btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

function randomToken() {
	return encode(crypto.getRandomValues(new Uint8Array(32)));
}

async function digest(value: string) {
	return encode(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}

function cookie(request: Request, name: string) {
	if (new URL(request.url).protocol === "https:") name = "__Host-" + name;
	return request.headers
		.get("Cookie")
		?.split(/;\s*/)
		.find((part) => part.startsWith(name + "="))
		?.slice(name.length + 1);
}

function setCookie(name: string, value: string, age: number, secure: boolean) {
	return `${secure ? "__Host-" : ""}${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? "; Secure" : ""}`;
}

function reply(body: unknown, status = 200, headers?: HeadersInit) {
	const response = Response.json(body, { status, headers });
	response.headers.set("Cache-Control", "no-store");
	response.headers.set("Referrer-Policy", "no-referrer");
	return response;
}

async function finishLogin(request: Request, env: Env, callback: URL) {
	const secure = callback.protocol === "https:";
	const query = new URL(request.url).searchParams;
	const [state, verifier] = (cookie(request, loginCookie) ?? "").split(".");
	const clear = { "Set-Cookie": setCookie(loginCookie, "", 0, secure) };
	const githubError = query.get("error");
	if (githubError) {
		const detail = (query.get("error_description") ?? githubError).slice(0, 200);
		return reply({ error: "GitHub refused sign-in: " + detail, code: githubError.slice(0, 64) }, 400, clear);
	}
	if (!state || !verifier)
		return reply({ error: "Sign-in cookie missing. Start sign-in again from this site.", code: "no_login_cookie" }, 400, clear);
	if (state !== query.get("state") || !query.get("code"))
		return reply({ error: "Sign-in expired or was started in another tab. Start again.", code: "state_mismatch" }, 400, clear);

	const exchange = await fetch("https://github.com/login/oauth/access_token", {
		method: "POST",
		headers: { Accept: "application/json" },
		body: new URLSearchParams({
			client_id: env.GITHUB_CLIENT_ID,
			client_secret: env.GITHUB_CLIENT_SECRET,
			redirect_uri: callback.href,
			code: query.get("code")!,
			code_verifier: verifier,
		}),
	});
	if (!exchange.ok) return reply({ error: "GitHub token exchange failed." }, 502, clear);
	const token = await exchange.json<{ access_token?: string; expires_in?: number }>();
	if (!token.access_token)
		return reply({ error: "GitHub declined sign-in. Start again." }, 401, clear);

	const profile = await fetch("https://api.github.com/user", {
		headers: {
			Authorization: `Bearer ${token.access_token}`,
			"User-Agent": "contexa",
			Accept: "application/vnd.github+json",
		},
	});
	if (!profile.ok) return reply({ error: "Could not verify GitHub identity." }, 502, clear);
	const { id, login } = await profile.json<{ id: number; login: string }>();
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
	const response = reply(null, 303, { ...clear, Location: callback.origin === "https://contexa-web-alpha.vercel.app" ? callback.origin + "/" : "/auth/session" });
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
	if (!session) return reply({ error: "Sign in with GitHub." }, 401);
	const hash = await digest(session);
	if (path === "/auth/logout") {
		if (request.headers.get("Origin") !== callback.origin)
			return reply({ error: "Invalid origin." }, 403);
		await env.contexa_db
			.prepare("DELETE FROM github_sessions WHERE session_hash = ?")
			.bind(hash)
			.run();
		return reply({ signedOut: true }, 200, {
			"Set-Cookie": setCookie(sessionCookie, "", 0, secure),
		});
	}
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
			),
		);
	} catch (error) {
		const status = (error as { status?: number }).status;
		if (error instanceof Error && error.message.startsWith("Invalid repo"))
			return reply({ error: error.message }, 400);
		return reply(
			{ error: "Could not read GitHub context." },
			status && [401, 403, 404].includes(status) ? status : 502,
		);
	}
}
