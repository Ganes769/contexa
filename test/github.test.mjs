import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { after, before, beforeEach, test } from "node:test";
import { Miniflare, Response } from "miniflare";
import { unstable_readConfig, unstable_splitSqlQuery } from "wrangler";

const hook = "https://worker.test/webhooks/github";
const mcp = "https://worker.test/mcp";
const secret = randomBytes(32).toString("hex");
const key = randomBytes(32).toString("hex");
const repository = { id: 42, full_name: "demo/project", private: true };
const envelope = { installation: { id: 17 }, repository, action: "opened" };
const issue = {
  id: 200,
  number: 2,
  title: "Bug report",
  body: null,
  state: "open",
  user: { login: "alice" },
  html_url: "https://github.com/demo/project/issues/2",
  updated_at: "2026-10-01T00:00:00Z",
};
const pr = {
  ...issue,
  id: 300,
  number: 3,
  title: "Fix 🐛",
  body: "Stored PR",
  merged_at: null,
  html_url: "https://github.com/demo/project/pull/3",
};
const comment = {
  id: 100,
  user: { login: "bob" },
  body: "Repro steps",
  html_url: issue.html_url + "#issuecomment-100",
  updated_at: issue.updated_at,
};
const review = {
  ...comment,
  body: "Check the branch",
  path: "src/main.ts",
  line: 8,
  html_url: pr.html_url + "#discussion_r100",
};
const later = "2026-10-02T00:00:00Z";
const routes = new Map();
const config = unstable_readConfig({});
const worker = new Miniflare({
  logRequests: false,
  workers: [
    {
      config: {
        name: "contexa-test",
        compatibilityDate: config.compatibility_date,
        compatibilityFlags: config.compatibility_flags,
        manifest: {
          mainModule: "index.js",
          modules: {
            "index.js": {
              type: "esm",
              contents: readFileSync(".wrangler/test-worker/index.js", "utf8"),
            },
          },
        },
        env: {
          contexa_db: { type: "d1", id: "isolated-test-db" },
          GITHUB_WEBHOOK_SECRET: { type: "text", value: secret },
          GITHUB_INSTALLATION_ID: { type: "text", value: "17" },
          GITHUB_ALLOWED_OWNER: { type: "text", value: "demo" },
          GITHUB_ALLOWED_REPO: { type: "text", value: "project" },
          MCP_API_KEY: { type: "text", value: key },
          GITHUB_CLIENT_ID: { type: "text", value: "test-client" },
          GITHUB_CLIENT_SECRET: { type: "text", value: "test-client-secret" },
          GITHUB_CALLBACK_URL: { type: "text", value: "https://worker.test/auth/github/callback" },
          GITHUB_APP_ID: { type: "text", value: "123" },
          GITHUB_PRIVATE_KEY: {
            type: "text",
            value: generateKeyPairSync("rsa", {
              modulusLength: 2048,
            }).privateKey.export({ format: "pem", type: "pkcs8" }),
          },
        },
      },
      dev: {
        outboundService: {
          type: "fetcher",
          async handler(request) {
            const path = new URL(request.url).pathname;
            if (path === "/app/installations/17/access_tokens") {
              return Response.json({
                token: "test-installation-token",
                expires_at: "2099-01-01T00:00:00Z",
              });
            }
            const data = routes.get(path.replace(/^\/repos\/demo\/project/, ""));
            if (typeof data === "function") return data(request);
            if (typeof data === "number")
              return Response.json({ message: "Unavailable" }, { status: data });
            if (!data) throw new Error("Unexpected GitHub request " + path);
            return Response.json(data);
          },
        },
      },
    },
  ],
});

let db;
before(async () => {
  db = await worker.getD1Database("contexa_db");
  for (const file of readdirSync("migrations")
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    const sql = readFileSync("migrations/" + file, "utf8");
    await db.batch(unstable_splitSqlQuery(sql).map((statement) => db.prepare(statement)));
  }
});
after(() => worker.dispose());
beforeEach(async () => {
  await db.batch(
    ["prs", "issues", "github_comments"].map((table) => db.prepare("DELETE FROM " + table)),
  );
  routes.clear();
  routes.set("", repository);
  routes.set("/pulls/3", { ...pr, body: "Live PR" });
  routes.set("/issues/2", { ...issue, title: "Live issue" });
  for (const path of [
    "/issues/2/comments",
    "/issues/3/comments",
    "/pulls/3/comments",
    "/pulls/3/commits",
    "/pulls/3/files",
  ]) {
    routes.set(path, []);
  }
});

function send(event, data, headers = {}) {
  const body = typeof data === "string" ? data : JSON.stringify({ ...envelope, ...data }, null, 2);
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  return worker.dispatchFetch(hook, {
    method: "POST",
    body,
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": event,
      "X-Hub-Signature-256": "sha256=" + signature,
      ...headers,
    },
  });
}

async function deliver(event, data) {
  const res = await send(event, data);
  assert.equal(res.status, 200, await res.text());
}

async function explain(query) {
  const res = await worker.dispatchFetch(mcp, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + key,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "explain_context",
        arguments: { query },
      },
    }),
  });
  const body = await res.text();
  assert.equal(res.status, 200, body);
  const response = JSON.parse(body.match(/^data: (.+)$/m)?.[1] ?? body);
  assert.ok(response.result, body);
  return response.result.content[0].text;
}

test("webhooks and MCP require independent credentials", async () => {
  assert.equal((await worker.dispatchFetch(hook)).status, 405);
  assert.equal((await worker.dispatchFetch(hook + "?key=" + key, { method: "POST" })).status, 401);
  assert.equal(
    (await worker.dispatchFetch(mcp, { headers: { Authorization: "Bearer " + secret } })).status,
    401,
  );
  assert.equal(
    (
      await send(
        "pull_request",
        { pull_request: pr },
        { "X-Hub-Signature-256": "sha256=" + "0".repeat(64) },
      )
    ).status,
    401,
  );
  assert.equal((await send("ping", {})).status, 200);
  assert.equal((await send("push", {})).status, 204);
  assert.equal((await send("pull_request", { pull_request: pr, installation: { id: 18 } })).status, 204);
  assert.equal((await send("issues", "bad json")).status, 400);
  assert.equal((await send("pull_request_review_comment", { action: "created", comment })).status, 400);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM prs").first()).n, 0);
});

test("signed PR deliveries are idempotent and older updates cannot undo a merge", async () => {
  await deliver("pull_request", { pull_request: pr });
  await deliver("pull_request", { pull_request: pr });
  await deliver("pull_request", {
    action: "closed",
    pull_request: {
      ...pr,
      state: "closed",
      merged_at: later,
      updated_at: later,
      body: null,
    },
  });
  await deliver("pull_request", { pull_request: pr });
  assert.deepEqual(
    (await db.prepare("SELECT repo, number, title, body, state FROM prs").all()).results,
    [{ repo: "demo/project", number: 3, title: "Fix 🐛", body: null, state: "merged" }],
  );
});

test("deleting an issue removes its comments and prevents old deliveries from restoring them", async () => {
  const discussion = { action: "created", issue, comment };
  await deliver("issue_comment", discussion);
  await deliver("issues", { issue });
  await deliver("issues", { action: "closed", issue: { ...issue, state: "closed", updated_at: later } });
  await deliver("issues", { issue });
  assert.equal(await db.prepare("SELECT state FROM issues").first("state"), "closed");
  assert.equal(await db.prepare("SELECT body FROM github_comments").first("body"), comment.body);
  await deliver("issues", { action: "deleted", issue });
  await deliver("issue_comment", discussion);
  await deliver("issues", { issue });
  assert.deepEqual(await db.prepare("SELECT title, body, author, deleted FROM issues").first(), {
    title: null,
    body: null,
    author: null,
    deleted: 1,
  });
  assert.equal(await db.prepare("SELECT COUNT(*) FROM github_comments").first("COUNT(*)"), 0);
});

test("PR discussion and inline review comments with the same ID update independently", async () => {
  const inline = { action: "created", pull_request: pr, comment: review };
  await deliver("issue_comment", { action: "created", issue: { number: 3 }, comment });
  await deliver("pull_request_review_comment", inline);
  await deliver("pull_request_review_comment", {
    ...inline,
    action: "edited",
    comment: { ...review, body: "Edited", line: null, original_line: 8, updated_at: later },
  });
  await deliver("pull_request_review_comment", inline);
  assert.deepEqual(
    (await db.prepare("SELECT kind, body, path, line FROM github_comments ORDER BY kind").all()).results,
    [
      { kind: "discussion", body: comment.body, path: null, line: null },
      { kind: "review", body: "Edited", path: review.path, line: 8 },
    ],
  );
  await deliver("pull_request_review_comment", { ...inline, action: "deleted" });
  await deliver("pull_request_review_comment", inline);
  assert.deepEqual(
    await db
      .prepare("SELECT body, author, path, deleted FROM github_comments WHERE kind = 'review'")
      .first(),
    { body: null, author: null, path: null, deleted: 1 },
  );
});

test("MCP prefers live data and only uses matching PR snapshots on a GitHub server error", async () => {
  await deliver("pull_request", { pull_request: pr });
  await deliver("pull_request_review_comment", { action: "created", pull_request: pr, comment: review });
  assert.match(await explain("#3"), /Live PR/);
  routes.set("/pulls/3", 503);
  routes.set("/pulls/3/comments", 502);
  const fallback = await explain("PR 3");
  assert.match(fallback, /Stored PR/);
  assert.match(fallback, /Check the branch/);
  assert.match(fallback, /GitHub webhook snapshot/);
  routes.set("", { ...repository, id: 78 });
  assert.match(await explain("#3"), /GitHub request failed/);
  routes.set("", repository);
  routes.set("/pulls/3", 404);
  assert.match(await explain("#3"), /not found/);
});

test("MCP can explain issues, including stored discussions, and refuses denied access", async () => {
  await deliver("issues", { issue });
  await deliver("issue_comment", { action: "created", issue, comment });
  routes.set("/issues/2/comments", 500);
  const result = await explain("issue #2");
  assert.match(result, /Live issue/);
  assert.match(result, /Repro steps/);
  routes.set("/issues/2/comments", []);
  routes.set("/issues/2", 502);
  assert.match(await explain("issue 2"), /Bug report/);
  routes.set("/issues/2", 403);
  assert.match(await explain("issue 2"), /GitHub request failed \(403\)/);
});

test("discussion edits and deletions stay in the right repository and cannot be replayed", async () => {
  const discussion = { action: "created", issue, comment };
  const other = { id: 99, full_name: "demo/other" };
  await deliver("issue_comment", discussion);
  await deliver("issue_comment", { ...discussion, repository: other });
  await deliver("issue_comment", {
    ...discussion,
    action: "edited",
    comment: { ...comment, updated_at: later, body: "Revised" },
  });
  await deliver("issue_comment", discussion);
  const rows = db.prepare("SELECT repo, body FROM github_comments ORDER BY repository_id");
  assert.deepEqual((await rows.all()).results, [
    { repo: repository.full_name, body: "Revised" },
    { repo: other.full_name, body: comment.body },
  ]);
  await deliver("issue_comment", { ...discussion, action: "deleted" });
  await deliver("issue_comment", discussion);
  assert.deepEqual((await rows.all()).results, [
    { repo: repository.full_name, body: null },
    { repo: other.full_name, body: comment.body },
  ]);
});

test("overlarge bodies are rejected before parsing or storage", async () => {
  const response = await send("issues", { issue: { ...issue, body: "a".repeat(2 * 1024 * 1024) } });
  assert.equal(response.status, 413);
  assert.equal(await db.prepare("SELECT COUNT(*) FROM issues").first("COUNT(*)"), 0);
});

test("GitHub issue and PR links select the linked repository", async () => {
  routes.set("/repos/demo/another/issues/2", { ...issue, title: "Linked issue" });
  routes.set("/repos/demo/another/issues/2/comments", []);
  const result = await explain("https://github.com/demo/another/issues/2#issuecomment-100");
  assert.match(result, /Linked issue/);
  assert.match(result, /Repository \(data\): "demo\/another"/);
  assert.match(await explain(pr.html_url + "#discussion_r100"), /Live PR/);
});

test("GitHub browser sign-in binds the callback and scopes evidence to the user", async () => {
  const origin = "https://worker.test";
  const call = (path, options) => worker.dispatchFetch(origin + path, { redirect: "manual", ...options });
  const home = await call("/");
  assert.equal(home.status, 200);
  assert.match(await home.text(), /href="https:\/\/worker.test\/auth\/github"/);
  assert.equal((await call("/favicon.ico")).status, 204);
  const start = await call("/auth/github");
  assert.equal(start.status, 302);
  const authorize = new URL(start.headers.get("location"));
  assert.equal(authorize.origin, "https://github.com");
  assert.equal(authorize.searchParams.get("redirect_uri"), origin + "/auth/github/callback");
  const login = start.headers.get("set-cookie").split(";")[0];
  const callback = "/auth/github/callback?code=temporary&state=";
  const state = authorize.searchParams.get("state");
  assert.equal((await call(callback + state)).status, 400);
  assert.equal((await call(callback + "wrong", { headers: { cookie: login } })).status, 400);
  routes.set("/login/oauth/access_token", async (request) => {
    const params = new URLSearchParams(await request.text());
    const challenge = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(params.get("code_verifier")));
    assert.equal(Buffer.from(challenge).toString("base64url"), authorize.searchParams.get("code_challenge"));
    assert.equal(params.get("client_secret"), "test-client-secret");
    return Response.json({ access_token: "user-token", expires_in: 3600 });
  });
  routes.set("/user", (request) => {
    assert.equal(request.headers.get("authorization"), "Bearer user-token");
    return Response.json({ id: 42, login: "alice" });
  });
  const done = await call(callback + state, { headers: { cookie: login } });
  assert.equal(done.status, 303);
  const session = done.headers.getSetCookie().find((c) => c.includes("contexa_session=")).split(";")[0];
  const headers = { cookie: session };
  assert.deepEqual(await (await call("/auth/session", { headers })).json(), { id: 42, login: "alice" });
  routes.set("/issues/2", (request) => {
    assert.match(request.headers.get("authorization"), /^(bearer|token) user-token$/i);
    return Response.json(issue);
  });
  assert.equal((await (await call("/api/context?query=issue%202", { headers })).json()).title, issue.title);
  routes.set("/issues/2", 404);
  assert.equal((await call("/api/context?query=issue%202", { headers })).status, 404);
  assert.equal((await call("/auth/logout", { method: "POST", headers: { ...headers, Origin: origin } })).status, 200);
  assert.equal((await call("/auth/session", { headers })).status, 401);
});

test("the Worker uses the configured public callback when reached through Vercel", async () => {
  const start = await worker.dispatchFetch("https://contexa.ganesh-mcp.workers.dev/auth/github", { redirect: "manual" });
  assert.equal(start.status, 302);
  assert.equal(new URL(start.headers.get("location")).searchParams.get("redirect_uri"), "https://worker.test/auth/github/callback");
  assert.match(start.headers.get("set-cookie"), /__Host-contexa_login=/);
});
