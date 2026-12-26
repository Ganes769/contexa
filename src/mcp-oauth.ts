import {
	AuthorizationError,
	CimdFetchError,
	GrantType,
	OAuthError,
	OAuthProvider,
	authorizationErrorRedirect,
	getOAuthApi,
	type ConsentDescription,
	type OAuthHelpers,
	type OAuthProviderOptions,
	type TokenExchangeCallbackOptions,
} from "@cloudflare/workers-oauth-provider";
import { digest, fetchGitHubUser, randomToken, requestGitHubToken, webSession } from "./github-oauth";

/** What a signed-in MCP client's requests carry, encrypted in its grant. Never log or return it. */
export type McpProps = {
	githubId: number;
	login: string;
	accessToken: string;
	/** Present when the GitHub App issues expiring user tokens. */
	refreshToken?: string;
	/** Unix seconds when `accessToken` expires. */
	expiresAt?: number;
};

const SCOPE = "contexa:read";
const ACCESS_TTL = 3600;
const localOrigin = "http://localhost:8787";
const githubCallbackPath = "/oauth/github/callback";

const now = () => Math.floor(Date.now() / 1000);
const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function page(title: string, body: string, status = 200, headers = new Headers()) {
	headers.set("Content-Type", "text/html; charset=utf-8");
	headers.set("Cache-Control", "no-store");
	headers.set("Referrer-Policy", "no-referrer");
	return new Response(
		`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem}button{font:inherit;padding:.4rem 1rem;margin-right:.5rem}</style>
<main>${body}</main></html>`,
		{ status, headers },
	);
}

/** `login`: the GitHub account this browser is signed in to on the website, if any. */
function consentPage(details: ConsentDescription, handle: string, headers: Headers, login?: string) {
	const name = escape(details.clientName);
	const origin = details.clientDomain
		? `Published by <strong>${escape(details.clientDomain)}</strong>.`
		: "This app registered itself, so its name is not verified.";
	const loopback = details.redirectIsLoopback
		? "<p><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>"
		: "";
	return page(
		`Connect ${details.clientName} to Contexa`,
		`<h1>Allow ${name} to use Contexa?</h1>
<p>${origin} Access will be sent to <strong>${escape(details.redirectHost)}</strong>.</p>
${loopback}
${
	login
		? `<p>You're signed in to Contexa as <strong>@${escape(login)}</strong>. ${name} can then read pull requests, issues and file history in the repositories that account can read.</p>
<form method="post">
<input type="hidden" name="handle" value="${escape(handle)}">
<button name="decision" value="approve">Allow</button><button name="decision" value="deny">Deny</button>
<p><button name="decision" value="github">Use a different GitHub account</button></p>
</form>`
		: `<p>Next you sign in with GitHub. ${name} can then read pull requests, issues and file history in the repositories your GitHub account can read.</p>
<form method="post">
<input type="hidden" name="handle" value="${escape(handle)}">
<button name="decision" value="approve">Allow and sign in with GitHub</button><button name="decision" value="deny">Deny</button>
</form>`
}`,
		200,
		headers,
	);
}

function failed(message: string, status = 400) {
	return page("Contexa sign-in failed", `<h1>Couldn't connect</h1><p>${escape(message)}</p><p>Start connecting again from your app.</p>`, status);
}

/** The provider's default handler: the consent page and the GitHub sign-in that follows it. */
function authorizeHandler(origin: string) {
	const githubCallback = origin + githubCallbackPath;
	return {
		async fetch(request: Request, env: Env) {
			// OAuthProvider adds its helpers to the env it hands this handler.
			const oauth = (env as Env & { OAUTH_PROVIDER: OAuthHelpers }).OAUTH_PROVIDER;
			const path = new URL(request.url).pathname;
			try {
				if (path === "/authorize" && request.method === "GET") {
					const authRequest = await oauth.parseAuthRequest(request);
					const details = await oauth.describeConsent(authRequest);
					const consent = await oauth.beginConsent(authRequest);
					const session = await webSession(request, env);
					return consentPage(details, consent.handle, consent.headers, session?.login);
				}
				if (path === "/authorize" && request.method === "POST") {
					if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) return failed("GitHub sign-in isn't configured on this server.", 503);
					const form = await request.formData();
					const handle = String(form.get("handle") ?? "");
					const decision = form.get("decision");
					if (decision !== "approve" && decision !== "github") {
						const denied = await oauth.denyConsent(request, handle);
						return new Response(null, { status: 302, headers: denied.headers });
					}
					const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
					// Signed in on the website already: connect with that GitHub sign-in, no second trip to GitHub.
					const session = decision === "approve" ? await webSession(request, env) : null;
					if (session) {
						const props: McpProps = {
							githubId: session.github_id,
							login: session.login,
							accessToken: session.access_token,
							expiresAt: session.expires_at,
						};
						const { redirectTo } = await oauth.completeAuthorization({
							request: approved.request,
							userId: String(session.github_id),
							metadata: { login: session.login },
							scope: approved.request.scope,
							props,
						});
						approved.headers.set("Location", redirectTo);
						return new Response(null, { status: 302, headers: approved.headers });
					}
					const verifier = randomToken();
					const { state, headers } = await oauth.beginUpstream(approved.request, {
						data: { verifier },
						headers: approved.headers,
					});
					const params = new URLSearchParams({
						client_id: env.GITHUB_CLIENT_ID,
						redirect_uri: githubCallback,
						state,
						code_challenge: await digest(verifier),
						code_challenge_method: "S256",
					});
					headers.set("Location", "https://github.com/login/oauth/authorize?" + params);
					return new Response(null, { status: 302, headers });
				}
				if (path === githubCallbackPath && request.method === "GET") {
					const query = new URL(request.url).searchParams;
					const { request: original, data, headers } = await oauth.finishUpstream<{ verifier: string }>(request);
					const back = (code: "access_denied" | "server_error", description: string) => {
						headers.set("Location", authorizationErrorRedirect(original, code, description));
						return new Response(null, { status: 302, headers });
					};
					if (query.get("error")) return back("access_denied", "GitHub sign-in was declined.");
					const token = await requestGitHubToken(env, {
						code: query.get("code") ?? "",
						redirect_uri: githubCallback,
						code_verifier: data.verifier,
					});
					if (!token.ok) {
						console.warn("GitHub token exchange failed for MCP sign-in", token.code);
						return back("server_error", "GitHub sign-in failed: " + token.detail);
					}
					const user = await fetchGitHubUser(token.access_token);
					if (!user) return back("server_error", "Could not verify the GitHub account.");
					const props: McpProps = {
						githubId: user.id,
						login: user.login,
						accessToken: token.access_token,
						refreshToken: token.refresh_token,
						expiresAt: token.expires_in ? now() + token.expires_in : undefined,
					};
					const { redirectTo } = await oauth.completeAuthorization({
						request: original,
						userId: String(user.id),
						metadata: { login: user.login },
						scope: original.scope,
						props,
					});
					headers.set("Location", redirectTo);
					return new Response(null, { status: 302, headers });
				}
				return new Response("Not found", { status: 404 });
			} catch (error) {
				if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
				if (error instanceof AuthorizationError) return failed(error.description);
				if (error instanceof CimdFetchError) return failed("This app could not be verified.");
				throw error;
			}
		},
	};
}

/**
 * Keeps the GitHub token behind a grant usable. GitHub App user tokens last eight hours, so
 * when a client refreshes its Contexa token near that point, refresh the GitHub token too and
 * keep the Contexa token from outliving it.
 */
async function refreshGitHub({ grantType, props, env }: TokenExchangeCallbackOptions<Env>) {
	const current = props as McpProps;
	if (!current.expiresAt) return;
	const left = current.expiresAt - now();
	if (grantType === GrantType.AUTHORIZATION_CODE) {
		return { accessTokenTTL: Math.max(60, Math.min(ACCESS_TTL, left - 60)) };
	}
	if (grantType !== GrantType.REFRESH_TOKEN || left > ACCESS_TTL + 300) return;
	if (!current.refreshToken) throw new OAuthError("invalid_grant", { description: "GitHub access expired. Sign in again." });
	const token = await requestGitHubToken(env, {
		grant_type: "refresh_token",
		refresh_token: current.refreshToken,
	});
	if (!token.ok && !token.status) {
		// bad_refresh_token and similar: the user revoked the app or the token is gone for good.
		throw new OAuthError("invalid_grant", { description: "GitHub access was revoked or expired. Sign in again." });
	}
	if (!token.ok) {
		throw new OAuthError("temporarily_unavailable", { description: "GitHub is unavailable. Try again.", statusCode: 503 });
	}
	const expiresIn = token.expires_in ?? 28800;
	const next: McpProps = {
		...current,
		accessToken: token.access_token,
		refreshToken: token.refresh_token ?? current.refreshToken,
		expiresAt: now() + expiresIn,
	};
	return { newProps: next, accessTokenTTL: Math.max(60, Math.min(ACCESS_TTL, expiresIn - 60)) };
}

const providers = new Map<string, OAuthProvider<Env>>();

function optionsFor(resource: string, apiHandler: ApiHandler): OAuthProviderOptions<Env> {
	const origin = new URL(resource).origin;
	return {
		apiRoute: "/mcp",
		apiHandler: { fetch: apiHandler },
		defaultHandler: authorizeHandler(origin),
		authorizeEndpoint: "/authorize",
		tokenEndpoint: "/oauth/token",
		clientRegistrationEndpoint: "/oauth/register",
		scopesSupported: [SCOPE],
		requiredScopes: [SCOPE],
		resourceMetadata: { resource, authorization_servers: [origin], resource_name: "Contexa" },
		accessTokenTTL: ACCESS_TTL,
		tokenExchangeCallback: refreshGitHub,
	};
}

function providerFor(resource: string, apiHandler: ApiHandler) {
	let provider = providers.get(resource);
	if (!provider) {
		provider = new OAuthProvider<Env>(optionsFor(resource, apiHandler));
		providers.set(resource, provider);
	}
	return provider;
}

/** AI apps this GitHub user has connected over MCP, newest first, one entry per app name. */
export async function connectedClients(env: Env, userId: string) {
	// Only the stored grants are read here, so the API handler is never called.
	const oauth = getOAuthApi(optionsFor(env.MCP_URL, async () => new Response(null, { status: 404 })), env);
	const { items } = await oauth.listUserGrants(userId, { limit: 50 });
	const clients = await Promise.all(
		items
			.sort((a, b) => b.createdAt - a.createdAt)
			.slice(0, 20)
			.map(async ({ clientId, createdAt }) => {
				const client = await oauth.lookupClient(clientId).catch(() => null);
				return { name: client?.clientName ?? "Unnamed app", connected_at: createdAt };
			}),
	);
	return clients.filter((client, i) => clients.findIndex((other) => other.name === client.name) === i);
}

type ApiHandler = (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response>;

/**
 * Serves MCP and its GitHub sign-in. The public MCP URL (`MCP_URL`, on the website) is the
 * token audience; the website forwards these routes here, so requests arrive on the Worker's
 * own hostname and are handled as if on the public origin. Local dev keeps
 * `http://localhost:8787/mcp`.
 */
export function handleMcp(request: Request, env: Env, ctx: ExecutionContext, apiHandler: ApiHandler) {
	const url = new URL(request.url);
	if (url.origin === localOrigin) return providerFor(localOrigin + "/mcp", apiHandler).fetch(request, env, ctx);
	const publicOrigin = new URL(env.MCP_URL).origin;
	if (url.origin !== publicOrigin) request = new Request(publicOrigin + url.pathname + url.search, request);
	return providerFor(env.MCP_URL, apiHandler).fetch(request, env, ctx);
}
