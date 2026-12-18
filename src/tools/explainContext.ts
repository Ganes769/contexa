import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Made-up data for testing the client connection. Replace with a real source.
const SAMPLES = [
  {
    pr: 1,
    title: "Add login rate limiting",
    files: ["src/auth/login.ts", "src/auth/rateLimit.ts"],
    why: "Repeated password guessing was slowing down the login endpoint.",
    decision: "Limit by account and IP together, so shared networks are not locked out.",
  },
  {
    pr: 2,
    title: "Cache user profiles",
    files: ["src/users/profile.ts", "src/cache.ts"],
    why: "Profile pages ran the same database query on every request.",
    decision: "Cache for 60 seconds and clear the entry whenever a profile is updated.",
  },
  {
    pr: 3,
    title: "Retry failed payment webhooks",
    files: ["src/payments/webhook.ts"],
    why: "Short outages caused payment events to be lost.",
    decision: "Retry with increasing delays, and ignore event IDs already processed.",
  },
];

function findSamples(query: string) {
  const pr = query.match(/^(?:pr\s*)?#?\s*(\d+)$/i);
  if (pr) return SAMPLES.filter((s) => s.pr === Number(pr[1]));

  const words = query.toLowerCase().split(/\s+/);
  return SAMPLES.filter((s) => {
    const text = [s.title, ...s.files, s.why, s.decision].join(" ").toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export function registerExplainContext(server: McpServer) {
  server.registerTool(
    "explain_context",
    {
      description:
        "Explain the context behind a file, pull request, or topic. Currently returns made-up sample data for testing.",
      inputSchema: z.object({
        query: z.string().trim().min(1).describe("A PR number, file path, or topic to explain"),
      }),
    },
    async ({ query }) => {
      const matches = findSamples(query);
      const body = matches.length
        ? matches
            .map((s) =>
              [
                `PR #${s.pr}: ${s.title}`,
                `Files: ${s.files.join(", ")}`,
                `Why: ${s.why}`,
                `Decision: ${s.decision}`,
              ].join("\n"),
            )
            .join("\n\n")
        : `No sample matches "${query}". Try "PR 1", "src/cache.ts", or "payment".`;

      return {
        content: [{ type: "text", text: `[SAMPLE DATA - not real]\n\n${body}` }],
      };
    },
  );
}
