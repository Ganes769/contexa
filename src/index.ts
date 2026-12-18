import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { registerExplainContext } from "./tools/explainContext";

function createServer() {
  const server = new McpServer({
    name: "contexa",
    version: "1.0",
  });

  registerExplainContext(server);

  return server;
}

const handler = createMcpHandler(createServer);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
