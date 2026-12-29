import { handleWebRequest } from "./github-oauth";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { handleGitHubWebhook } from "./connectors/github/webhook";
import { handleDashboard } from "./dashboard";
import { handleJiraAuth } from "./connectors/jira/jira-oauth";
import { handleInstalled } from "./installation";
import { handleMcp, type McpProps } from "./mcp-oauth";
import { handleRepository } from "./repository";
import { handleSearch } from "./search";
import { registerExplainContext } from "./tools/explainContext";
import { registerSearchGithub } from "./tools/searchGithub";
import { registerSearchJira } from "./tools/searchJira";

function createServer(env: Env, { accessToken, githubId }: McpProps, local: boolean) {
  const server = new McpServer({ name: "contexa", version: "1.0" });
  registerExplainContext(server, env, accessToken, githubId, local);
  registerSearchJira(server, env, githubId);
  registerSearchGithub(server, env, accessToken);
  return server;
}

// Reached only with a valid Contexa OAuth token; ctx.props holds the user's GitHub identity and token.
function signedInMcp(request: Request, env: Env, ctx: ExecutionContext) {
  const props = ctx.props as McpProps;
  const local = new URL(request.url).hostname === "localhost";
  return createMcpHandler(() => createServer(env, props, local))(request, env, ctx);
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
    if (["/auth/jira", "/auth/jira/callback", "/auth/jira/status", "/auth/jira/disconnect"].includes(path)) {
      return handleJiraAuth(request, env);
    }
    if (path === "/auth/github/installed") return handleInstalled(request, env);
    if (path === "/api/dashboard") return handleDashboard(request, env);
    if (path === "/api/repository") return handleRepository(request, env);
    if (path === "/api/search/github" || path === "/api/search/jira") {
      return handleSearch(request, env);
    }
    if (path === "/webhooks/github") {
      return handleGitHubWebhook(request, env);
    }

    // Everything else is MCP: clients sign in with GitHub (discovery, /authorize, /oauth/*, and /mcp with a token).
    return handleMcp(request, env, ctx, signedInMcp);
  },
} satisfies ExportedHandler<Env>;
