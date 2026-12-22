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
    if (new URL(request.url).pathname === "/webhooks/github") {
      return handleGitHubWebhook(request, env);
    }

    if (!env.MCP_API_KEY) return new Response("Server is missing MCP_API_KEY", { status: 500 });
    if (!authorized(request, env.MCP_API_KEY)) return new Response("Unauthorized", { status: 401 });

    return createMcpHandler(() => createServer(env))(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
