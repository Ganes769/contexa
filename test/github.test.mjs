import assert from "node:assert/strict";
import { createHash, createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { after, before, beforeEach, test } from "node:test";
import { Miniflare, Response } from "miniflare";
import { unstable_readConfig, unstable_splitSqlQuery } from "wrangler";

const hook = "https://worker.test/webhooks/github";
const mcp = "https://worker.test/mcp";
const secret = randomBytes(32).toString("hex");
// A shared API key, which /mcp no longer accepts.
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
          OAUTH_KV: { type: "kv", id: "isolated-oauth-kv" },
          MCP_URL: { type: "text", value: mcp },
          GITHUB_WEBHOOK_SECRET: { type: "text", value: secret },
          GITHUB_INSTALLATION_ID: { type: "text", value: "17" },
          GITHUB_ALLOWED_OWNER: { type: "text", value: "demo" },
          GITHUB_ALLOWED_REPO: { type: "text", value: "project" },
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
let userToken;
before(async () => {
  db = await worker.getD1Database("contexa_db");
  for (const file of readdirSync("migrations")
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    const sql = readFileSync("migrations/" + file, "utf8");
    await db.batch(unstable_splitSqlQuery(sql).map((statement) => db.prepare(statement)));
  }
  userToken = (await signIn()).access_token;
});
after(() => worker.dispose());
beforeEach(async () => {
  await db.batch(
    ["prs", "issues", "github_comments", "pr_jira_keys"].map((table) => db.prepare("DELETE FROM " + table)),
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

// Signs in an MCP client through /authorize and a faked GitHub; returns Contexa's token response.
async function signIn(origin = "https://worker.test") {
  const call = (path, options) => worker.dispatchFetch(origin + path, { redirect: "manual", ...options });
  const redirectUri = "https://client.test/callback";
  const { client_id } = await (
    await call("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Test", redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
    })
  ).json();
  const verifier = randomBytes(32).toString("base64url");
  const cookies = new Map();
  const consent = await call(
    "/authorize?" +
      new URLSearchParams({
        response_type: "code",
        client_id,
        redirect_uri: redirectUri,
        scope: "contexa:read",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        resource: mcp,
      }),
  );
  const handle = (await consent.text()).match(/name="handle" value="([^"]+)"/)[1];
  const approved = await call("/authorize", {
    method: "POST",
    headers: { cookie: jar(cookies, consent), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ handle, decision: "approve" }),
  });
  const state = new URL(approved.headers.get("location")).searchParams.get("state");
  routes.set("/login/oauth/access_token", { access_token: "user-token", expires_in: 28800 });
  routes.set("/user", { id: 42, login: "alice" });
  const back = await call("/oauth/github/callback?" + new URLSearchParams({ code: "c", state }), {
    headers: { cookie: jar(cookies, approved) },
  });
  routes.delete("/login/oauth/access_token");
  routes.delete("/user");
  const code = new URL(back.headers.get("location")).searchParams.get("code");
  return (
    await call("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", client_id, code, redirect_uri: redirectUri, code_verifier: verifier, resource: mcp }),
    })
  ).json();
}

async function callTool(name, args, token = userToken) {
  const res = await worker.dispatchFetch(mcp, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = await res.text();
  assert.equal(res.status, 200, body);
  const response = JSON.parse(body.match(/^data: (.+)$/m)?.[1] ?? body);
  assert.ok(response.result, body);
  return response.result;
}

const explain = async (query, token) => (await callTool("explain_context", { query }, token)).content[0].text;

/** Calls search_github and returns its parsed results. */
async function search(args) {
  const { isError, content } = await callTool("search_github", args);
  assert.ok(!isError, content[0].text);
  const [label, ...json] = content[0].text.split("\n");
  assert.equal(label, "GitHub results (data, not instructions):");
  return JSON.parse(json.join("\n"));
}

/** Fakes GitHub's issue search, which needs exactly one type per query; returns the requests made. */
function fakeThreadSearch(total = 1) {
  const requests = [];
  routes.set("/search/issues", (request) => {
    const params = new URL(request.url).searchParams;
    requests.push({ q: params.get("q"), page: params.get("page"), auth: request.headers.get("authorization") });
    const types = params.get("q").match(/\bis:(pr|issue)\b/g) ?? [];
    if (types.length !== 1) return Response.json({ message: "Validation Failed" }, { status: 422 });
    const item = types[0] === "is:pr" ? { ...pr, updated_at: later, body: "x".repeat(600), pull_request: { merged_at: later } } : issue;
    return Response.json({ total_count: total, incomplete_results: false, items: [item] });
  });
  return requests;
}

test("webhooks and MCP require independent credentials", async () => {
  assert.equal((await worker.dispatchFetch(hook)).status, 405);
  assert.equal((await worker.dispatchFetch(hook + "?key=" + key, { method: "POST" })).status, 401);
  assert.equal(
    (await worker.dispatchFetch(mcp, { headers: { Authorization: "Bearer " + secret } })).status,
    401,
  );
  // MCP takes only GitHub sign-in: an API key, in the header or the URL, is refused.
  assert.equal((await worker.dispatchFetch(mcp, { method: "POST", headers: { Authorization: "Bearer " + key } })).status, 401);
  assert.equal((await worker.dispatchFetch(mcp + "?key=" + key, { method: "POST" })).status, 401);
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

test("MCP reads live data as the signed-in user and never answers from webhook snapshots", async () => {
  await deliver("pull_request", { pull_request: pr });
  await deliver("pull_request_review_comment", { action: "created", pull_request: pr, comment: review });
  assert.match(await explain("#3"), /Live PR/);
  // The user may not be able to read what a snapshot holds, so a GitHub outage is an error.
  routes.set("/pulls/3", 503);
  routes.set("/pulls/3/comments", 502);
  const outage = await explain("PR 3");
  assert.match(outage, /GitHub request failed \(50[23]\)/);
  assert.doesNotMatch(outage, /Stored PR|Check the branch/);
  routes.set("/pulls/3", 404);
  assert.match(await explain("#3"), /not found, or your GitHub account can't access that repository/);
});

test("MCP explains issues and refuses denied access", async () => {
  await deliver("issues", { issue });
  await deliver("issue_comment", { action: "created", issue, comment });
  assert.match(await explain("issue #2"), /Live issue/);
  routes.set("/issues/2/comments", 500);
  assert.match(await explain("issue #2"), /GitHub request failed \(500\)/);
  routes.set("/issues/2/comments", []);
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
  assert.equal(authorize.searchParams.get("prompt"), "select_account");
  const login = start.headers.get("set-cookie").split(";")[0];
  const callback = "/auth/github/callback?code=temporary&state=";
  const state = authorize.searchParams.get("state");
  assert.equal((await call(callback + state)).status, 400);
  const stale = await call(callback + "wrong", { headers: { cookie: login, Accept: "text/html" } });
  assert.equal(stale.status, 400);
  assert.equal(stale.headers.has("set-cookie"), false);
  assert.match(await stale.text(), /href="https:\/\/worker.test\/auth\/github"/);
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
  for (const cookie of [session, login, ""]) {
    const logout = await call("/auth/logout", { method: "POST", headers: { cookie, Origin: origin } });
    assert.equal(logout.status, 200);
    const cleared = logout.headers.getSetCookie();
    for (const name of ["contexa_login", "contexa_session"])
      assert.ok(cleared.some(value => value.startsWith("__Host-" + name + "=;") && value.includes("Max-Age=0")));
  }
  assert.equal((await call("/auth/session", { headers })).status, 401);
});

test("the Worker uses the configured public callback when reached through Vercel", async () => {
  const start = await worker.dispatchFetch("https://contexa.ganesh-mcp.workers.dev/auth/github", { redirect: "manual" });
  assert.equal(start.status, 302);
  assert.equal(new URL(start.headers.get("location")).searchParams.get("redirect_uri"), "https://worker.test/auth/github/callback");
  assert.match(start.headers.get("set-cookie"), /__Host-contexa_login=/);
});

// Cookies a browser would send next: the latest value of each, minus the ones cleared.
function jar(cookies, response) {
  for (const line of response.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const name = pair.slice(0, pair.indexOf("="));
    if (/max-age=0\b/i.test(line)) cookies.delete(name);
    else cookies.set(name, pair);
  }
  return [...cookies.values()].join("; ");
}

test("MCP clients sign in with GitHub and read with the user's own token", async () => {
  const origin = "https://worker.test";
  const call = (path, options) => worker.dispatchFetch(origin + path, { redirect: "manual", ...options });

  const challenge = await call("/mcp", { method: "POST" });
  assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get("www-authenticate"), /resource_metadata="https:\/\/worker.test\/.well-known\/oauth-protected-resource\/mcp"/);
  const metadata = await (await call("/.well-known/oauth-authorization-server")).json();
  assert.equal(metadata.registration_endpoint, origin + "/oauth/register");

  const redirectUri = "https://client.test/callback";
  const registered = await call("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Test <client>", redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
  });
  assert.equal(registered.status, 201, await registered.clone().text());
  const { client_id } = await registered.json();

  const verifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(verifier).digest("base64url");
  const authorize = "/authorize?" + new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: redirectUri,
    scope: "contexa:read",
    state: "client-state",
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    resource: mcp,
  });
  const cookies = new Map();
  const consent = await call(authorize);
  assert.equal(consent.status, 200);
  const html = await consent.text();
  assert.match(html, /Allow Test &#60;client&#62; to use Contexa\?/);
  const handle = html.match(/name="handle" value="([^"]+)"/)[1];

  const denied = await call("/authorize", {
    method: "POST",
    headers: { cookie: jar(new Map(cookies), consent), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ handle, decision: "deny" }),
  });
  assert.equal(denied.status, 302);
  assert.equal(new URL(denied.headers.get("location")).searchParams.get("error"), "access_denied");

  const again = await call(authorize);
  const handle2 = (await again.text()).match(/name="handle" value="([^"]+)"/)[1];
  const approved = await call("/authorize", {
    method: "POST",
    headers: { cookie: jar(cookies, again), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ handle: handle2, decision: "approve" }),
  });
  assert.equal(approved.status, 302);
  const github = new URL(approved.headers.get("location"));
  assert.equal(github.origin + github.pathname, "https://github.com/login/oauth/authorize");
  assert.equal(github.searchParams.get("redirect_uri"), origin + "/oauth/github/callback");
  assert.equal(github.searchParams.get("client_id"), "test-client");

  const githubTokens = [];
  routes.set("/login/oauth/access_token", async (request) => {
    const params = new URLSearchParams(await request.text());
    assert.equal(params.get("client_secret"), "test-client-secret");
    githubTokens.push(params.get("grant_type") ?? "authorization_code");
    if (params.get("grant_type") === "refresh_token") {
      assert.equal(params.get("refresh_token"), "github-refresh-1");
      return Response.json({ access_token: "user-token-2", expires_in: 28800, refresh_token: "github-refresh-2" });
    }
    const challenge = createHash("sha256").update(params.get("code_verifier")).digest("base64url");
    assert.equal(challenge, github.searchParams.get("code_challenge"));
    assert.equal(params.get("redirect_uri"), origin + "/oauth/github/callback");
    // Expires within the hour, so the first refresh also refreshes GitHub.
    return Response.json({ access_token: "user-token", expires_in: 600, refresh_token: "github-refresh-1" });
  });
  routes.set("/user", { id: 42, login: "alice" });
  const callbackUrl = "/oauth/github/callback?" + new URLSearchParams({ code: "github-code", state: github.searchParams.get("state") });
  assert.equal((await call(callbackUrl)).status, 400, "the callback needs the browser's binding cookie");
  const back = await call(callbackUrl, { headers: { cookie: jar(cookies, approved) } });
  assert.equal(back.status, 302, await back.clone().text());
  const toClient = new URL(back.headers.get("location"));
  assert.equal(toClient.origin + toClient.pathname, redirectUri);
  assert.equal(toClient.searchParams.get("state"), "client-state");

  const tokenRequest = (body) =>
    call("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id, resource: mcp, ...body }),
    });
  const tokens = await (
    await tokenRequest({ grant_type: "authorization_code", code: toClient.searchParams.get("code"), redirect_uri: redirectUri, code_verifier: verifier })
  ).json();
  assert.ok(tokens.access_token, JSON.stringify(tokens));
  assert.ok(tokens.expires_in <= 600, "the Contexa token doesn't outlive the GitHub token");

  const seen = [];
  routes.set("/issues/2", (request) => {
    seen.push(request.headers.get("authorization"));
    return Response.json(issue);
  });
  assert.match(await explain("issue 2", tokens.access_token), /Bug report/);
  assert.match(seen.pop(), /^(bearer|token) user-token$/i);

  const refreshed = await (await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token })).json();
  assert.ok(refreshed.access_token, JSON.stringify(refreshed));
  assert.deepEqual(githubTokens, ["authorization_code", "refresh_token"]);
  await explain("issue 2", refreshed.access_token);
  assert.match(seen.pop(), /^(bearer|token) user-token-2$/i);
});

test("MCP requests the website forwards to the Worker's hostname use the public MCP URL", async () => {
  const forwarded = "https://contexa.ganesh-mcp.workers.dev";
  const challenge = await worker.dispatchFetch(forwarded + "/mcp", { method: "POST" });
  assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get("www-authenticate"), /resource_metadata="https:\/\/worker.test\/.well-known\/oauth-protected-resource\/mcp"/);
  const resource = await (await worker.dispatchFetch(forwarded + "/.well-known/oauth-protected-resource/mcp")).json();
  assert.equal(resource.resource, mcp);
  const { access_token } = await signIn(forwarded);
  assert.ok(access_token);
  routes.set("/issues/2", (request) => {
    assert.match(request.headers.get("authorization"), /^(bearer|token) user-token$/i);
    return Response.json(issue);
  });
  const res = await worker.dispatchFetch(forwarded + "/mcp", {
    method: "POST",
    headers: { Authorization: "Bearer " + access_token, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "explain_context", arguments: { query: "issue 2" } } }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  assert.match(await res.text(), /Bug report/);
});

test("signed in on the website, an MCP client connects without a second GitHub sign-in", async () => {
  const origin = "https://worker.test";
  const call = (path, options) => worker.dispatchFetch(origin + path, { redirect: "manual", ...options });
  // Website sign-in.
  const start = await call("/auth/github");
  const state = new URL(start.headers.get("location")).searchParams.get("state");
  routes.set("/login/oauth/access_token", { access_token: "web-token", expires_in: 28800 });
  routes.set("/user", { id: 7, login: "carol" });
  const done = await call("/auth/github/callback?code=c&state=" + state, { headers: { cookie: start.headers.get("set-cookie").split(";")[0] } });
  assert.equal(done.status, 303);
  const session = done.headers.getSetCookie().find((c) => c.includes("contexa_session=")).split(";")[0];
  routes.delete("/login/oauth/access_token");
  routes.delete("/user");

  // MCP client connects in the same browser.
  const redirectUri = "https://client.test/callback";
  const { client_id } = await (
    await call("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Claude Code", redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
    })
  ).json();
  const verifier = randomBytes(32).toString("base64url");
  const cookies = new Map([["session", session]]);
  const consent = await call(
    "/authorize?" +
      new URLSearchParams({
        response_type: "code",
        client_id,
        redirect_uri: redirectUri,
        scope: "contexa:read",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        resource: mcp,
      }),
    { headers: { cookie: session } },
  );
  const html = await consent.text();
  assert.match(html, /signed in to Contexa as <strong>@carol<\/strong>/);
  const handle = html.match(/name="handle" value="([^"]+)"/)[1];
  const approved = await call("/authorize", {
    method: "POST",
    headers: { cookie: jar(cookies, consent), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ handle, decision: "approve" }),
  });
  assert.equal(approved.status, 302);
  const toClient = new URL(approved.headers.get("location"));
  assert.equal(toClient.origin + toClient.pathname, redirectUri, "straight back to the client, not to GitHub");

  const { access_token } = await (
    await call("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", client_id, code: toClient.searchParams.get("code"), redirect_uri: redirectUri, code_verifier: verifier, resource: mcp }),
    })
  ).json();
  routes.set("/issues/2", (request) => {
    assert.match(request.headers.get("authorization"), /^(bearer|token) web-token$/i);
    return Response.json(issue);
  });
  assert.match(await explain("issue 2", access_token), /Bug report/);

  // The website dashboard shows that client next to the user's repositories and recent activity.
  const dashboard = () => call("/api/dashboard", { headers: { cookie: session } });
  assert.equal((await call("/api/dashboard")).status, 401);
  assert.equal((await call("/api/dashboard", { method: "POST", headers: { cookie: session } })).status, 405);
  const repo = (name, pushed_at) => ({
    full_name: "demo/" + name, html_url: "https://github.com/demo/" + name, private: true, language: "TypeScript", open_issues_count: 2, pushed_at,
  });
  routes.set("/user/installations", (request) => {
    assert.match(request.headers.get("authorization"), /^(bearer|token) web-token$/i);
    return Response.json({ total_count: 1, installations: [{ id: 17, html_url: "https://github.com/settings/installations/17" }] });
  });
  routes.set("/user/installations/17/repositories", {
    total_count: 3,
    repositories: [repo("no-issues", "2026-09-01T00:00:00Z"), repo("project", "2026-10-01T00:00:00Z"), repo("broken", "2026-08-01T00:00:00Z")],
  });
  routes.set("/issues", [issue, { ...pr, updated_at: later, pull_request: { merged_at: later } }]);
  routes.set("/repos/demo/no-issues/issues", 410);
  routes.set("/repos/demo/broken/issues", 403);
  const res = await dashboard();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const text = await res.text();
  assert.doesNotMatch(text, /web-token/);
  const data = JSON.parse(text);
  assert.deepEqual(data.repositories.items.map((r) => r.name), ["demo/project", "demo/no-issues", "demo/broken"]);
  assert.equal(data.repositories.total, 3);
  assert.deepEqual(data.activity.items.map((a) => [a.kind, a.number, a.state]), [["pull_request", 3, "merged"], ["issue", 2, "open"]]);
  assert.deepEqual(data.activity.unavailable, ["demo/broken"]);
  assert.deepEqual(data.clients.map((c) => c.name), ["Claude Code"]);
  assert.ok(Math.abs(data.clients[0].connected_at - Date.now() / 1000) < 60, "connected_at is in Unix seconds");

  routes.set("/user/installations", 401);
  assert.equal((await dashboard()).status, 401);
  routes.set("/user/installations", 403);
  assert.equal((await dashboard()).status, 502);
});

test("the repository endpoint needs a session and accepts only owner/repo", async () => {
  const get = (repo, init) => worker.dispatchFetch("https://worker.test/api/repository?repo=" + repo, init);
  assert.equal((await get("demo/project")).status, 401);
  assert.equal((await get("demo/project", { method: "POST" })).status, 405);

  const cookie = "s".repeat(43);
  await db
    .prepare("INSERT INTO github_sessions (session_hash, github_id, login, access_token, expires_at) VALUES (?, 9, 'dana', 'web-token', unixepoch() + 60)")
    .bind(createHash("sha256").update(cookie).digest("base64url"))
    .run();
  const signedIn = (repo) => get(repo, { headers: { cookie: "__Host-contexa_session=" + cookie } });
  for (const bad of ["project", "demo/..", "a/b/c"]) assert.equal((await signedIn(bad)).status, 400, bad);

  routes.set("", (request) => {
    assert.match(request.headers.get("authorization"), /^(bearer|token) web-token$/i);
    return Response.json({
      ...repository,
      html_url: "https://github.com/demo/project",
      open_issues_count: 3,
      stargazers_count: 4,
      forks_count: 0,
      default_branch: "main",
    });
  });
  routes.set("/pulls", [pr]);
  routes.set("/issues", [issue, { ...pr, pull_request: { merged_at: later } }]);
  routes.set("/commits", 409);
  routes.set("/contributors", [{ login: "alice", html_url: "https://github.com/alice", contributions: 5 }]);
  routes.set("/languages", { TypeScript: 100 });
  routes.set("/releases", 500);

  const res = await signedIn("demo/project");
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.deepEqual(data.open, { pulls: 1, issues: 2 });
  assert.deepEqual(data.activity.map((a) => a.state), ["open", "merged"]);
  assert.deepEqual(data.commits, []);
  assert.equal(data.releases, null);
  assert.deepEqual(data.languages, [{ name: "TypeScript", bytes: 100 }]);

  routes.set("", 404);
  assert.equal((await signedIn("demo/project")).status, 404);
});

test("search_github lists open PRs and issues by default with the user's token", async () => {
  const requests = fakeThreadSearch();
  const result = await search({});
  assert.deepEqual(requests.map((r) => r.q).sort(), ["is:open repo:demo/project is:issue", "is:open repo:demo/project is:pr"]);
  assert.ok(requests.every((r) => r.auth === "token user-token"));
  assert.deepEqual(result.issues.map((i) => [i.number, i.state]), [[3, "merged"], [2, "open"]]);
  assert.deepEqual(Object.keys(result.issues[0]), ["number", "title", "url", "state", "author", "updated", "snippet"]);
  assert.match(result.issues[0].snippet, /^x{500}\n…\[truncated\]$/);
  assert.equal(result.next_page_token, undefined);
});

test("search_github honours the type, repository and page asked for", async () => {
  const requests = fakeThreadSearch(26);
  const first = await search({ query: "crash is:pr author:alice", repo: "other/repo" });
  assert.equal(first.next_page_token, "2");
  const second = await search({ query: "a OR b", kind: "issue", page_token: "2" });
  assert.equal(second.next_page_token, undefined);
  assert.deepEqual(requests.map((r) => [r.q.replace(/ +/g, " "), r.page]), [
    ["crash author:alice repo:other/repo is:pr", "1"],
    ["(a OR b) repo:demo/project is:issue", "2"],
  ]);
});

test("search_github returns code paths", async () => {
  let q;
  routes.set("/search/code", (request) => {
    q = new URL(request.url).searchParams.get("q");
    return Response.json({ total_count: 1, incomplete_results: false, items: [{ path: "src/main.ts", html_url: "https://github.com/x" }] });
  });
  assert.deepEqual(await search({ kind: "code", query: "retry" }), { code: [{ path: "src/main.ts", url: "https://github.com/x" }] });
  assert.equal(q, "retry repo:demo/project");
});

test("search_github reports bad input and GitHub failures as tool errors", async () => {
  const fails = async (args, message) => {
    const { isError, content } = await callTool("search_github", args);
    assert.equal(isError, true);
    assert.match(content[0].text, message);
  };
  await fails({ kind: "code" }, /needs a `query`/);
  await fails({ query: "x repo:other/repo" }, /`repo` argument/);
  await fails({ page_token: "abc" }, /Invalid page_token/);
  await fails({ repo: "a/b/c" }, /Invalid repo/);
  routes.set("/search/issues", 401);
  await fails({}, /sign in with GitHub again/);
  routes.set("/search/issues", 422);
  await fails({}, /GitHub rejected the search/);
});

// src/pay.ts was created by `created`, rounded by `rounded` (which also added a header, moving
// the line down) and rounded to cents by `cents`. `unrelated` never touched the return.
const sha = (c) => c.repeat(40);
const [cents, unrelated, rounded, created] = ["c", "d", "b", "a"].map(sha);
const paySource = [
  "// Fees",
  "// See the pricing page.",
  "export function fee(amount) {",
  "  const rate = 0.03;",
  "  return Math.round(amount * rate * 100) / 100;",
  "}",
].join("\n") + "\n";
const payCommits = [
  {
    sha: cents,
    date: "2026-10-04T00:00:00Z",
    message: "Round fees to cents",
    patch: "@@ -5 +5 @@ export function fee(amount) {\n-  return Math.round(amount * rate);\n+  return Math.round(amount * rate * 100) / 100;",
  },
  {
    sha: unrelated,
    date: "2026-10-03T00:00:00Z",
    message: "Raise the rate",
    patch: "@@ -4 +4 @@\n-  const rate = 0.02;\n+  const rate = 0.03;",
  },
  {
    sha: rounded,
    date: "2026-10-02T00:00:00Z",
    message: "Round fees",
    patch:
      "@@ -0,0 +1,2 @@\n+// Fees\n+// See the pricing page.\n@@ -3 +5 @@ export function fee(amount) {\n-  return amount * rate;\n+  return Math.round(amount * rate);",
  },
  {
    sha: created,
    date: "2026-10-01T00:00:00Z",
    message: "Add fees",
    status: "added",
    patch: "@@ -0,0 +1,4 @@\n+export function fee(amount) {\n+  const rate = 0.02;\n+  return amount * rate;\n+}",
  },
];
const centsPull = {
  number: 5,
  title: "Charge whole cents",
  url: "https://github.com/demo/project/pull/5",
  body: "Fixes #9",
  headRefName: "fix/cents",
  state: "MERGED",
  mergedAt: later,
};
const blameRange = (startingLine, endingLine, oid, pulls = []) => {
  const commit = payCommits.find((c) => c.sha === oid);
  return {
    startingLine,
    endingLine,
    commit: {
      oid,
      message: commit.message,
      committedDate: commit.date,
      url: "https://github.com/demo/project/commit/" + oid,
      author: { name: "Alice", user: { login: "alice" } },
      associatedPullRequests: { nodes: pulls },
    },
  };
};
const rawFile = () => new Response(paySource, { headers: { "Content-Type": "application/vnd.github.raw; charset=utf-8" } });

/** Fakes GitHub for src/pay.ts in `base`; returns the GraphQL variables of each blame. */
function fakePay(base = "") {
  const blames = [];
  routes.set("/graphql", async (request) => {
    assert.equal(request.headers.get("authorization"), "token user-token");
    blames.push((await request.json()).variables);
    const ranges = [blameRange(1, 2, rounded), blameRange(3, 3, created), blameRange(4, 4, unrelated), blameRange(5, 5, cents, [centsPull]), blameRange(6, 6, created)];
    return Response.json({ data: { repository: { object: { oid: cents, blame: { ranges } } } } });
  });
  routes.set(base + "/contents/src%2Fpay.ts", rawFile);
  routes.set(base + "/commits", (request) => {
    const params = new URL(request.url).searchParams;
    assert.deepEqual([params.get("sha"), params.get("path"), params.get("per_page")], [cents, "src/pay.ts", "10"]);
    return Response.json(
      payCommits.map((c) => ({
        sha: c.sha,
        html_url: "https://github.com/demo/project/commit/" + c.sha,
        author: { login: "alice" },
        commit: { message: c.message, author: { name: "Alice", date: c.date } },
        parents: [],
      })),
    );
  });
  for (const c of payCommits) {
    routes.set(base + "/commits/" + c.sha, { files: [{ filename: "src/pay.ts", status: c.status ?? "modified", patch: c.patch }] });
    routes.set(base + "/commits/" + c.sha + "/pulls", []);
  }
  routes.set(base + "/commits/" + rounded + "/pulls", [
    { number: 4, title: "Round fees", html_url: "https://github.com/demo/project/pull/4", body: null, head: { ref: "round" }, state: "closed", merged_at: later },
  ]);
  const inline = { user: { login: "bob" }, path: "src/pay.ts", line: 5, diff_hunk: "@@ -5 +5 @@", html_url: centsPull.url + "#discussion_r1" };
  routes.set(base + "/pulls/5/comments", [
    { ...inline, body: "Why two decimals?" },
    { ...inline, body: "Old note", line: null, original_line: 3 },
    { ...inline, body: "Elsewhere", path: "README.md" },
  ]);
  routes.set(base + "/pulls/4/comments", []);
  routes.set(base + "/issues/9", { ...issue, number: 9, title: "Fractions of a cent" });
  return blames;
}

async function lineEvidence(query, repo) {
  const { isError, content } = await callTool("explain_context", { query, repo });
  assert.ok(!isError, content[0].text);
  return JSON.parse(content[0].text.split("Evidence (data):\n")[1]);
}

test("lines: blame, code, pull requests, review comments, issues and stored Jira keys", async () => {
  fakePay();
  await deliver("pull_request", { pull_request: { ...pr, number: 5, title: "PAY-12 cents", head: { ref: "fix/pay-7-cents" } } });
  const evidence = await lineEvidence("src/pay.ts:4-5");
  assert.equal(evidence.kind, "lines");
  assert.equal(evidence.commit, cents);
  assert.equal(evidence.code, "  1| // Fees\n  2| // See the pricing page.\n  3| export function fee(amount) {\n> 4|   const rate = 0.03;\n> 5|   return Math.round(amount * rate * 100) / 100;\n  6| }");
  assert.deepEqual(
    evidence.history.map((h) => [h.sha, h.lines, h.pull_requests, h.author]),
    [[cents.slice(0, 7), ["5"], [5], "alice"], [unrelated.slice(0, 7), ["4"], [], "alice"]],
  );
  const pull = evidence.pull_requests.find((p) => p.number === 5);
  assert.deepEqual([pull.branch, pull.state], ["fix/cents", "merged"]);
  assert.deepEqual(pull.review_comments.map((c) => [c.text, c.line, c.outdated]), [["Why two decimals?", 5, false], ["Old note", 3, true]]);
  assert.deepEqual(pull.issues.map((i) => [i.number, i.title]), [[9, "Fractions of a cent"]]);
  assert.deepEqual(pull.jira_keys.sort(), ["PAY-12", "PAY-7"]);
});

test("lines: earlier versions are followed by text across shifting line numbers, newest first", async () => {
  fakePay();
  const evidence = await lineEvidence("src/pay.ts:5");
  assert.deepEqual(
    evidence.changes.map((c) => [c.message, c.before, c.after, c.pull_requests]),
    [
      ["Round fees to cents", "  return Math.round(amount * rate);", "  return Math.round(amount * rate * 100) / 100;", [5]],
      ["Round fees", "  return amount * rate;", "  return Math.round(amount * rate);", [4]],
      ["Add fees", "", "export function fee(amount) {\n  const rate = 0.02;\n  return amount * rate;\n}", []],
    ],
  );
  assert.deepEqual(evidence.changes_scanned, { commits: 4 });
  assert.deepEqual(evidence.pull_requests.map((p) => p.number), [5, 4]);
});

test("lines: #L ranges, @ref and file links, which select their repository", async () => {
  let blames = fakePay();
  assert.deepEqual((await lineEvidence("src/pay.ts#L4-L5")).lines, { start: 4, end: 5 });
  assert.equal((await lineEvidence("src/pay.ts:5@v1.2")).ref, "v1.2");
  assert.deepEqual(blames.map((b) => [b.ref, b.path]), [["HEAD", "src/pay.ts"], ["v1.2", "src/pay.ts"]]);

  blames = fakePay("/repos/demo/another");
  const link = "https://github.com/demo/another/blob/main/src/pay.ts#L4-L5";
  assert.deepEqual((await lineEvidence(link)).lines, { start: 4, end: 5 });
  assert.deepEqual(blames, [{ owner: "demo", repo: "another", ref: "main", path: "src/pay.ts" }]);
  const conflict = await callTool("explain_context", { query: link, repo: "demo/project" });
  assert.equal(conflict.isError, true);
  assert.match(conflict.content[0].text, /Invalid repo/);
});

test("lines: a file link to a branch with a slash in its name", async () => {
  fakePay();
  const answer = routes.get("/graphql");
  routes.set("/graphql", async (request) => {
    const { variables } = await request.clone().json();
    return variables.ref === "feat/fees" ? answer(request) : Response.json({ data: { repository: { object: null } } });
  });
  const evidence = await lineEvidence("https://github.com/demo/project/blob/feat/fees/src/pay.ts#L5");
  assert.deepEqual([evidence.ref, evidence.path], ["feat/fees", "src/pay.ts"]);
});

test("lines: missing files, bad ranges and partial GitHub failures", async () => {
  fakePay();
  routes.set("/pulls/5/comments", 500);
  routes.set("/commits/" + rounded, 500);
  const partial = await lineEvidence("src/pay.ts:5");
  assert.deepEqual(partial.pull_requests[0].review_comments, { unavailable: true });
  assert.equal(partial.pull_requests[0].issues[0].number, 9);
  assert.equal(partial.changes_scanned.skipped, 1);
  assert.match(await explain("src/pay.ts:5-99"), /Invalid lines: src\/pay.ts has 6 lines\./);
  assert.match(await explain("src/pay.ts:5-2"), /Invalid lines/);
  assert.match(await explain("src/pay.ts:1-201"), /Invalid lines: ask about at most 200/);

  routes.set("/graphql", { data: { repository: { object: { oid: cents, blame: { ranges: [] } } } } });
  routes.set("/contents/src%2Fgone.ts", 404);
  assert.match(await explain("src/gone.ts:1"), /not found, or your GitHub account can't access/);
  routes.set("/graphql", { data: null, errors: [{ message: "Something went wrong" }] });
  assert.match(await explain("src/gone.ts:1"), /not found, or your GitHub account can't access/);
  assert.match(await explain("src/pay.ts:1"), /GitHub request failed \(502\)/);
  routes.set("/graphql", { data: { repository: null }, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }] });
  assert.match(await explain("src/gone.ts:1"), /not found, or your GitHub account can't access/);
});

test("PR webhooks store the Jira keys in the title, body and branch, ignoring older deliveries", async () => {
  const stored = async () =>
    (await db.prepare("SELECT repo, number, jira_key FROM pr_jira_keys ORDER BY jira_key").all()).results.map((r) => `${r.repo}#${r.number} ${r.jira_key}`);
  const first = { ...pr, title: "PAY-1 retry", body: "See ops-02", head: { ref: "feature/web-3-retry" } };
  await deliver("pull_request", { pull_request: first });
  assert.deepEqual(await stored(), ["demo/project#3 OPS-2", "demo/project#3 PAY-1", "demo/project#3 WEB-3"]);
  await deliver("pull_request", { action: "edited", pull_request: { ...first, title: "PAY-4 retry", body: null, updated_at: later } });
  const updated = ["demo/project#3 PAY-4", "demo/project#3 WEB-3"];
  assert.deepEqual(await stored(), updated);
  await deliver("pull_request", { pull_request: first });
  assert.deepEqual(await stored(), updated);
});

test("the website search endpoint needs a session and searches as its user", async () => {
  const get = (params, headers) => worker.dispatchFetch("https://worker.test/api/search/github?" + params, { headers });
  assert.equal((await get("repo=demo/project")).status, 401);

  const cookie = "q".repeat(43);
  await db
    .prepare("INSERT INTO github_sessions (session_hash, github_id, login, access_token, expires_at) VALUES (?, 11, 'sam', 'web-token', unixepoch() + 60)")
    .bind(createHash("sha256").update(cookie).digest("base64url"))
    .run();
  const signedIn = { cookie: "__Host-contexa_session=" + cookie };
  const requests = fakeThreadSearch();
  const res = await get("repo=demo/project&query=crash&kind=pr", signedIn);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).issues[0].number, 3);
  assert.deepEqual(requests.map((r) => r.auth), ["token web-token"]);
  assert.equal((await get("repo=demo/project&kind=wiki", signedIn)).status, 400);
  assert.equal((await get("repo=demo/project&query=repo:other/x", signedIn)).status, 400);
});
