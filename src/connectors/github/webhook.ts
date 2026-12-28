import { Buffer } from "node:buffer";
import { storeComment } from "./comment";
import { storeIssue } from "./issue";
import { type PullRequest, storeJiraKeys, upsertPullRequest } from "./pull-request";
import { eventSchemas, type GitHubPullRequestPayload } from "./types";

export function mapPullRequest(payload: GitHubPullRequestPayload): PullRequest {
  const { installation, repository, pull_request: pr } = payload;
  return {
    id: pr.id,
    installation_id: installation.id,
    repository_id: repository.id,
    repo: repository.full_name,
    number: pr.number,
    title: pr.title,
    body: pr.body,
    author: pr.user?.login ?? null,
    url: pr.html_url,
    state: pr.merged_at ? "merged" : pr.state,
    updated_at: pr.updated_at,
  };
}

function supportedEvent(event: string): event is keyof typeof eventSchemas {
  return Object.prototype.hasOwnProperty.call(eventSchemas, event);
}

async function verifySignature(secret: string, digest: string, raw: Uint8Array) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify("HMAC", key, Buffer.from(digest, "hex"), raw);
}

export async function handleGitHubWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
  }
  if (!env.GITHUB_WEBHOOK_SECRET || !env.GITHUB_INSTALLATION_ID) {
    return new Response("GitHub webhook is not configured", { status: 503 });
  }

  const signature = request.headers.get("X-Hub-Signature-256")?.match(/^sha256=([a-f\d]{64})$/i);
  if (!signature) return new Response("Invalid signature", { status: 401 });

  // Bound unauthenticated input, including requests with no Content-Length.
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body) {
    for await (const chunk of request.body) {
      size += chunk.byteLength;
      if (size > 2 * 1024 * 1024) return new Response("Payload too large", { status: 413 });
      chunks.push(chunk);
    }
  }
  const raw = Buffer.concat(chunks, size);
  if (!(await verifySignature(env.GITHUB_WEBHOOK_SECRET, signature[1], raw))) {
    return new Response("Invalid signature", { status: 401 });
  }

  const event = request.headers.get("X-GitHub-Event");
  if (!event) return new Response("Missing GitHub event", { status: 400 });
  if (event !== "ping" && !supportedEvent(event)) {
    return new Response(null, { status: 204 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw.toString("utf8"));
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }
  if (event === "ping") return Response.json({ message: "pong" });

  const result = eventSchemas[event].safeParse(payload);
  if (!result.success) return new Response("Invalid GitHub payload", { status: 400 });
  if (String(result.data.installation.id) !== env.GITHUB_INSTALLATION_ID) {
    return new Response(null, { status: 204 });
  }

  try {
    const data = result.data;
    if ("comment" in data) await storeComment(env.contexa_db, data);
    else if ("issue" in data) await storeIssue(env.contexa_db, data);
    else {
      const pr = mapPullRequest(data);
      if (await upsertPullRequest(env.contexa_db, pr))
        await storeJiraKeys(env.contexa_db, pr, [pr.title, pr.body, data.pull_request.head?.ref]);
    }
    return Response.json({ success: true });
  } catch {
    console.error("GitHub webhook write failed", {
      event,
      delivery: request.headers.get("X-GitHub-Delivery"),
    });
    return new Response("Could not store GitHub event", { status: 500 });
  }
}
