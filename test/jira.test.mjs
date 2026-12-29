import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { after, before, test } from "node:test";
import { Miniflare, Response } from "miniflare";
import { unstable_readConfig, unstable_splitSqlQuery } from "wrangler";

const origin = "https://worker.test";
const config = unstable_readConfig({});
const tokenRequests = [];
let refreshFails = false;

const doc = (text) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
const issue = {
  key: "ABC-1",
  names: { customfield_10010: "Acceptance criteria", status: "Status" },
  fields: {
    summary: "Add Jira",
    status: { self: "x", name: "In Progress", id: "3" },
    customfield_10010: doc("Must link pull requests"),
    customfield_10011: null,
    issuelinks: [{ type: { name: "Blocks", outward: "blocks" }, outwardIssue: { key: "ABC-2", fields: { summary: "Next" } } }],
  },
};

const jiraRequests = [];
async function atlassian(request) {
  const url = new URL(request.url);
  jiraRequests.push(url.pathname);
  if (url.hostname === "auth.atlassian.com") {
    const body = await request.json();
    tokenRequests.push(body);
    if (body.grant_type === "refresh_token" && refreshFails)
      return Response.json({ error: "invalid_grant" }, { status: 403 });
    const n = tokenRequests.length;
    return Response.json({ access_token: "jira-" + n, refresh_token: "refresh-" + n, expires_in: 3600 });
  }
  const path = url.pathname;
  if (path === "/oauth/token/accessible-resources")
    return Response.json([{ id: "cloud-1", url: "https://demo.atlassian.net", name: "demo", scopes: ["read:jira-work"] }]);
  const api = path.replace("/ex/jira/cloud-1/rest/api/3", "");
  if (api === "/issue/ABC-1") return Response.json(issue);
  if (api === "/issue/ABC-1/comment") {
    // Two pages, to check pagination.
    const startAt = Number(url.searchParams.get("startAt"));
    return Response.json({ total: 2, comments: [{ author: { displayName: "Bob" }, body: doc("comment " + startAt) }] });
  }
  if (api === "/issue/ABC-1/changelog")
    return Response.json({ total: 1, values: [{ author: { displayName: "Bob" }, items: [{ field: "status", fromString: "To Do", toString: "In Progress" }] }] });
  if (api === "/issue/ABC-1/worklog") return Response.json({ total: 0, worklogs: [] });
  if (api === "/issue/ABC-1/remotelink") return Response.json({}, { status: 403 });
  if (api === "/project/search")
    return Response.json({ total: 5000, values: Array.from({ length: 100 }, () => ({ key: "PAY", name: "Pay" })) });
  if (/^\/issue\/PAY-\d+$/.test(api)) {
    assert.equal(url.searchParams.get("expand"), "names,changelog");
    return Response.json({
      key: api.slice(7),
      fields: { summary: "Fees", comment: { total: 1, comments: [{ author: { displayName: "Bob" }, body: doc("Agreed") }] } },
      changelog: { total: 0, histories: [] },
    });
  }
  if (api === "/search/jql") {
    const next = url.searchParams.get("nextPageToken");
    return Response.json({ issues: [{ key: next ? "ABC-2" : "ABC-1", fields: { summary: "Listed" } }], ...(!next && { nextPageToken: "page-2" }) });
  }
  return new Response("Unexpected Jira request " + path, { status: 500 });
}

// The most expensive question about lines: a branch with slashes in a file link, ten commits to
// compare, six changes outside blame, and more Jira projects and keys than are read.
const shas = Array.from({ length: 10 }, (_, i) => i.toString(16).repeat(40));
const githubRequests = [];
async function fakeLines(url, request) {
  const path = url.pathname.replace("/repos/demo/lines", "");
  if (url.pathname !== "/graphql" && path === url.pathname) return;
  githubRequests.push(path);
  if (path === "/graphql") {
    const { variables } = await request.json();
    if (variables.ref !== "a/b/c") return Response.json({ data: { repository: { object: null } } });
    const commit = { oid: "f".repeat(40), message: "PAY-1", committedDate: "2026-10-01T00:00:00Z", url: "u", author: null, associatedPullRequests: { nodes: [] } };
    return Response.json({ data: { repository: { object: { oid: "f".repeat(40), blame: { ranges: [{ startingLine: 1, endingLine: 1, commit }] } } } } });
  }
  if (path === "/contents/x.ts") return new Response("value 0", { headers: { "Content-Type": "text/plain" } });
  if (path === "/commits")
    return Response.json(shas.map((sha, i) => ({ sha, html_url: "u", commit: { message: `PAY-${i + 2}`, author: {} }, parents: [] })));
  const n = shas.indexOf(path.split("/")[2]);
  if (path.endsWith("/pulls") && n >= 0)
    return Response.json([0, 1].map((j) => ({ number: n * 2 + j + 1, title: "t", html_url: "u", body: "Fixes #100, closes #101", head: { ref: "r" }, state: "closed" })));
  if (n >= 0) return Response.json({ files: [{ filename: "x.ts", patch: `@@ -1 +1 @@\n-value ${n + 1}\n+value ${n}` }] });
  if (path.endsWith("/comments")) return Response.json([]);
  if (path.startsWith("/issues/")) return Response.json({ number: 100, title: "t" });
}

const worker = new Miniflare({
  logRequests: false,
  workers: [
    {
      config: {
        name: "contexa-jira-test",
        compatibilityDate: config.compatibility_date,
        compatibilityFlags: config.compatibility_flags,
        manifest: {
          mainModule: "index.js",
          modules: { "index.js": { type: "esm", contents: readFileSync(".wrangler/test-worker/index.js", "utf8") } },
        },
        env: {
          contexa_db: { type: "d1", id: "jira-test-db" },
          OAUTH_KV: { type: "kv", id: "jira-oauth-kv" },
          ...Object.fromEntries(
            Object.entries({
              MCP_URL: origin + "/mcp",
              GITHUB_CALLBACK_URL: origin + "/auth/github/callback",
              GITHUB_ALLOWED_OWNER: "demo",
              GITHUB_ALLOWED_REPO: "project",
              GITHUB_CLIENT_ID: "gh-client",
              GITHUB_CLIENT_SECRET: "gh-secret",
              JIRA_CLIENT_ID: "jira-client",
              JIRA_CLIENT_SECRET: "jira-secret",
            }).map(([name, value]) => [name, { type: "text", value }]),
          ),
        },
      },
      dev: {
        outboundService: {
          type: "fetcher",
          async handler(request) {
            const url = new URL(request.url);
            if (url.hostname.endsWith("atlassian.com")) return atlassian(request);
            if (url.pathname === "/login/oauth/access_token") return Response.json({ access_token: "gh-token" });
            if (url.pathname === "/user") return Response.json({ id: 7, login: "alice" });
            if (url.pathname === "/search/issues")
              return Response.json({ total_count: 1, items: [{ number: 5, title: "ABC-1: Jira", state: "open", html_url: "https://github.com/demo/project/pull/5" }] });
            if (url.pathname === "/user/repos") return Response.json([{ full_name: "demo/shop" }, { full_name: "other/repo" }]);
            if (url.pathname === "/repos/demo/project/branches") return Response.json([{ name: "main" }, { name: "abc-10-unrelated" }]);
            if (url.pathname === "/repos/demo/shop/branches") return Response.json([{ name: "feature/abc-01-retries" }]);
            if (url.pathname === "/repos/demo/shop/pulls") return Response.json([]);
            if (url.pathname === "/repos/demo/shop") return Response.json({ default_branch: "main" });
            if (url.pathname.startsWith("/repos/demo/shop/compare/"))
              return Response.json({ commits: [{ sha: "abcdef123", commit: { message: "Add retry" } }], files: [{ filename: "retry.ts", status: "added" }] });
            const lines = fakeLines(url, request);
            if (lines) return lines;
            if (url.pathname === "/search/commits") return Response.json({ total_count: 0, items: [] });
            return new Response("Unexpected request " + url, { status: 500 });
          },
        },
      },
    },
  ],
});

let db;
let session;
const call = (path, options = {}) =>
  worker.dispatchFetch(origin + path, { redirect: "manual", ...options, headers: { cookie: session ?? "", ...options.headers } });
const cookiesOf = (res) => res.headers.getSetCookie().map((c) => c.split(";")[0]);
const link = () => db.prepare("SELECT * FROM jira_links WHERE github_id = 7").first();

before(async () => {
  db = await worker.getD1Database("contexa_db");
  for (const file of readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort()) {
    const sql = readFileSync("migrations/" + file, "utf8");
    await db.batch(unstable_splitSqlQuery(sql).map((statement) => db.prepare(statement)));
  }
  const start = await call("/auth/github");
  const state = new URL(start.headers.get("location")).searchParams.get("state");
  const back = await call("/auth/github/callback?code=c&state=" + state, { headers: { cookie: cookiesOf(start).join("; ") } });
  session = cookiesOf(back).find((c) => c.startsWith("__Host-contexa_session="));
});
after(() => worker.dispose());

async function connect() {
  const start = await call("/auth/jira");
  const authorize = new URL(start.headers.get("location"));
  const cookie = [session, ...cookiesOf(start)].join("; ");
  const back = await call("/auth/jira/callback?code=j&state=" + authorize.searchParams.get("state"), { headers: { cookie } });
  return { authorize, cookie, back };
}

async function mcp(name, args) {
  const redirectUri = "https://client.test/callback";
  const { client_id } = await (
    await call("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Test", redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
    })
  ).json();
  const { createHash } = await import("node:crypto");
  const verifier = "v".repeat(43);
  const consent = await call(
    "/authorize?" +
      new URLSearchParams({
        response_type: "code",
        client_id,
        redirect_uri: redirectUri,
        scope: "contexa:read",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        resource: origin + "/mcp",
      }),
  );
  const handle = (await consent.text()).match(/name="handle" value="([^"]+)"/)[1];
  const approved = await call("/authorize", {
    method: "POST",
    headers: { cookie: [session, ...cookiesOf(consent)].join("; "), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ handle, decision: "approve" }),
  });
  const code = new URL(approved.headers.get("location")).searchParams.get("code");
  const { access_token } = await (
    await call("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", client_id, code, redirect_uri: redirectUri, code_verifier: verifier, resource: origin + "/mcp" }),
    })
  ).json();
  const res = await call("/mcp", {
    method: "POST",
    headers: { Authorization: "Bearer " + access_token, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await res.text();
  const response = JSON.parse(body.match(/^data: (.+)$/m)?.[1] ?? body);
  assert.ok(response.result, body);
  return response.result.content[0].text;
}

test("Jira sign-in needs a GitHub session and a matching state", async () => {
  const anonymous = await call("/auth/jira", { headers: { cookie: "" } });
  assert.equal(anonymous.headers.get("location"), origin + "/auth/github");
  const start = await call("/auth/jira");
  const forged = await call("/auth/jira/callback?code=j&state=forged", { headers: { cookie: [session, ...cookiesOf(start)].join("; ") } });
  assert.equal(forged.status, 400);
  assert.equal(await link(), null);
  assert.equal(tokenRequests.length, 0);
});

test("connecting stores the site and tokens for the GitHub user", async () => {
  const { authorize, back } = await connect();
  assert.equal(authorize.searchParams.get("audience"), "api.atlassian.com");
  assert.match(authorize.searchParams.get("scope"), /offline_access/);
  assert.equal(back.status, 303);
  assert.equal(back.headers.get("location"), origin + "/dashboard");
  assert.equal((await link()).site_url, "https://demo.atlassian.net");
  assert.deepEqual(await (await call("/auth/jira/status")).json(), {
    configured: true,
    connected: true,
    site_url: "https://demo.atlassian.net",
  });
});

test("an issue key returns every field, all comment pages and the GitHub mentions", async () => {
  const result = await (await call("/api/context?query=ABC-1")).json();
  assert.equal(result.jira.fields["Acceptance criteria"], "Must link pull requests");
  assert.equal(result.jira.fields.Status, "In Progress");
  assert.deepEqual(result.jira.comments.items.map((c) => c.text), ["comment 0", "comment 1"]);
  assert.deepEqual(result.jira.issue_links, [{ relation: "blocks", issue: "ABC-2: Next (unknown)" }]);
  assert.deepEqual(result.jira.unavailable, ["remote links"]);
  assert.equal(result.github.pull_requests[0].number, 5);
});

test("search_jira pages through results with an expired token refreshed and rotated", async () => {
  await db.prepare("UPDATE jira_links SET expires_at = 0").run();
  const before = (await link()).refresh_token;
  assert.match(await mcp("search_jira", {}), /"next_page_token": "page-2"/);
  assert.equal(tokenRequests.at(-1).refresh_token, before);
  assert.notEqual((await link()).refresh_token, before);
  assert.match(await mcp("search_jira", { page_token: "page-2" }), /ABC-2/);
});

test("a revoked refresh token removes the link and asks to reconnect", async () => {
  await db.prepare("UPDATE jira_links SET expires_at = 0").run();
  refreshFails = true;
  assert.match(await mcp("search_jira", {}), /Reconnect at https:\/\/worker\.test\/auth\/jira/);
  assert.equal(await link(), null);
  refreshFails = false;
});

test("disconnect requires the site's origin and deletes the link", async () => {
  await connect();
  assert.equal((await call("/auth/jira/disconnect", { method: "POST" })).status, 403);
  assert.ok(await link());
  assert.equal((await call("/auth/jira/disconnect", { method: "POST", headers: { Origin: origin } })).status, 200);
  assert.equal(await link(), null);
});

test("a zero-padded key with its title finds the ticket and branches in other repositories", async () => {
  await connect();
  const result = await (await call("/api/context?query=" + encodeURIComponent("ABC-01 Decide how to handle retries"))).json();
  assert.equal(result.key, "ABC-1");
  assert.equal(result.jira.key, "ABC-1");
  assert.deepEqual(result.github.branches.searched, ["demo/project", "demo/shop"]);
  const [branch] = result.github.branches.matches;
  assert.equal(branch.branch, "feature/abc-01-retries");
  assert.deepEqual(branch.changed_files, [{ path: "retry.ts", status: "added" }]);
  assert.equal(result.github.branches.matches.length, 1);
});

test("the most expensive question about lines stays within 50 requests", async () => {
  await connect();
  await db.prepare("UPDATE jira_links SET expires_at = 0 WHERE github_id = 7").run();
  jiraRequests.length = 0;
  const text = await mcp("explain_context", { query: "https://github.com/demo/lines/blob/a/b/c/x.ts#L1" });
  const evidence = JSON.parse(text.split("Evidence (data):\n")[1]);
  assert.equal(evidence.changes.length, 6);
  assert.equal(evidence.pull_requests.length, 4);
  assert.equal(evidence.jira.issues.length, 5);
  assert.ok(evidence.jira.more_keys.length);
  assert.equal(evidence.jira.issues[0].comments.items[0].text, "Agreed");
  assert.deepEqual([githubRequests.length, jiraRequests.length], [33, 11]);
});

test("the website Jira search needs a connection, and returns issues once there is one", async () => {
  await db.prepare("DELETE FROM jira_links").run();
  assert.equal((await call("/api/search/jira")).status, 409);
  await connect();
  const res = await call("/api/search/jira?query=retry");
  assert.equal(res.status, 200);
  assert.ok((await res.json()).issues.length);
});
