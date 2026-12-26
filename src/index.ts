import { handleWebRequest } from "./github-oauth";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { handleGitHubWebhook } from "./connectors/github/webhook";
import { handleDashboard } from "./dashboard";
import { handleMcp, type McpProps } from "./mcp-oauth";
import { registerExplainContext } from "./tools/explainContext";

function createServer(env: Env, userToken: string) {
  const server = new McpServer({ name: "contexa", version: "1.0" });
  registerExplainContext(server, env, userToken);
  return server;
}

// Reached only with a valid Contexa OAuth token; ctx.props holds the user's GitHub token.
function signedInMcp(request: Request, env: Env, ctx: ExecutionContext) {
  const { accessToken } = ctx.props as McpProps;
  return createMcpHandler(() => createServer(env, accessToken))(request, env, ctx);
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
    if (path === "/api/dashboard") return handleDashboard(request, env);
    if (path === "/webhooks/github") {
      return handleGitHubWebhook(request, env);
    }

    // Everything else is MCP: clients sign in with GitHub (discovery, /authorize, /oauth/*, and /mcp with a token).
    return handleMcp(request, env, ctx, signedInMcp);
  },
} satisfies ExportedHandler<Env>;
