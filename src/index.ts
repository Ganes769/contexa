import { handleWebRequest } from "./github-oauth";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { handleGitHubWebhook } from "./connectors/github/webhook";
import { registerExplainContext } from "./tools/explainContext";

function createServer(env: Env) {
  const server = new McpServer({ name: "contexa", version: "1.0" });
  registerExplainContext(server, env);
  return server;
}

function sameSecret(got: string, want: string) {
  const a = new TextEncoder().encode(got);
  const b = new TextEncoder().encode(want);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

// Accepts the key as a Bearer header (Claude Code, curl) or as ?key= in the URL
// (claude.ai connectors, which can't send custom headers).
function authorized(request: Request, key: string) {
  const header = request.headers.get("Authorization") ?? "";
  const fromUrl = new URL(request.url).searchParams.get("key") ?? "";
  return sameSecret(header, `Bearer ${key}`) || sameSecret(fromUrl, key);
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" || request.method === "HEAD") {
      if (path === "/favicon.ico") return new Response(null, { status: 204 });
      if (path === "/") {
        // Start sign-in on the callback's origin so the login cookie is there when GitHub returns.
        const url = new URL(request.url);
        const callback = new URL(env.GITHUB_CALLBACK_URL);
        const signIn = url.hostname === "localhost" ? "/auth/github" : callback.origin + "/auth/github";
        const page = `<!doctype html><html lang="en"><meta charset="utf-8">
          <meta name="viewport" content="width=device-width,initial-scale=1"><title>Contexa</title>
          <main><h1>Contexa</h1><a href="${signIn}">Sign in with GitHub</a></main></html>`;
        return new Response(request.method === "HEAD" ? null : page, {
          headers: { "Content-Type": "text/html; charset=utf-8", "Referrer-Policy": "no-referrer" },
        });
      }
    }
    if (["/auth/github", "/auth/github/callback", "/auth/session", "/auth/logout", "/api/context"].includes(path)) {
      return handleWebRequest(request, env);
    }
    if (path === "/webhooks/github") {
      return handleGitHubWebhook(request, env);
    }

    if (!env.MCP_API_KEY) return new Response("Server is missing MCP_API_KEY", { status: 500 });
    if (!authorized(request, env.MCP_API_KEY)) return new Response("Unauthorized", { status: 401 });

    return createMcpHandler(() => createServer(env))(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
