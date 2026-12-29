import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { after, before, beforeEach, test } from "node:test";
import { Miniflare, Response } from "miniflare";
import { unstable_readConfig, unstable_splitSqlQuery } from "wrangler";

const origin = "https://worker.test";
const config = unstable_readConfig({});
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

let admins = [{ id: 1 }];
let members = [{ id: 2 }, { id: 3 }];
let membersForbidden = false;

function github(request) {
  const url = new URL(request.url);
  if (url.pathname === "/user/installations")
    return Response.json({
      total_count: 2,
      installations: [
        { id: 10, repository_selection: "selected", account: { id: 500, login: "acme", type: "Organization" } },
        { id: 11, repository_selection: "all", account: { id: 1, login: "ada", type: "User" } },
      ],
    });
  const listed = url.pathname.match(/^\/user\/installations\/(10|11)\/repositories$/);
  if (listed) {
    const owner = listed[1] === "10" ? "acme" : "ada";
    return Response.json({
      total_count: 1,
      repositories: [{ full_name: owner + "/app", html_url: "u", private: true, open_issues_count: 0 }],
    });
  }
  if (/^\/repos\/(acme|ada)\/app\/issues$/.test(url.pathname)) return Response.json([]);
  if (url.pathname === "/app/installations/10/access_tokens")
    return Response.json({ token: "installation-token", expires_at: "2099-01-01T00:00:00Z" }, { status: 201 });
  if (url.pathname === "/orgs/acme/members") {
    if (membersForbidden) return Response.json({ message: "Forbidden" }, { status: 403 });
    return Response.json(url.searchParams.get("role") === "admin" ? admins : members);
  }
  return new Response("Unexpected GitHub request " + url.pathname, { status: 500 });
}

const worker = new Miniflare({
  logRequests: false,
  workers: [
    {
      config: {
        name: "contexa-installation-test",
        compatibilityDate: config.compatibility_date,
        compatibilityFlags: config.compatibility_flags,
        manifest: {
          mainModule: "index.js",
          modules: { "index.js": { type: "esm", contents: readFileSync(".wrangler/test-worker/index.js", "utf8") } },
        },
        env: {
          contexa_db: { type: "d1", id: "installation-test-db" },
          ...Object.fromEntries(
            Object.entries({
              GITHUB_CALLBACK_URL: origin + "/auth/github/callback",
              GITHUB_APP_ID: "1",
              GITHUB_PRIVATE_KEY: privateKey,
            }).map(([name, value]) => [name, { type: "text", value }]),
          ),
        },
      },
      dev: { outboundService: { type: "fetcher", handler: github } },
    },
  ],
});

let db;
const rows = async (sql) => (await db.prepare(sql).all()).results;
const install = (id, cookie = "__Host-contexa_session=ada") =>
  worker.dispatchFetch(`${origin}/auth/github/installed?installation_id=${id}&setup_action=install`, {
    headers: { Cookie: cookie },
    redirect: "manual",
  });

before(async () => {
  db = await worker.getD1Database("contexa_db");
  for (const file of readdirSync("migrations").sort())
    for (const sql of unstable_splitSqlQuery(readFileSync("migrations/" + file, "utf8"))) await db.prepare(sql).run();
  // Ada (1) and Grace (2) are signed in; member 3 isn't.
  for (const [token, id] of [["ada", 1], ["grace", 2]])
    await db
      .prepare("INSERT INTO github_sessions VALUES (?, ?, ?, 'token', unixepoch() + 3600)")
      .bind(createHash("sha256").update(token).digest("base64url"), id, token)
      .run();
});
beforeEach(async () => {
  membersForbidden = false;
  admins = [{ id: 1 }];
  members = [{ id: 2 }, { id: 3 }];
  for (const table of ["org_members", "installations", "organizations"]) await db.prepare("DELETE FROM " + table).run();
});
after(() => worker.dispose());

test("records an org installation and its signed-in members, once", async () => {
  for (let i = 0; i < 2; i++) {
    const response = await install(10);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("Location"), origin + "/dashboard");
  }
  assert.deepEqual(await rows("SELECT github_org_id, name FROM organizations"), [{ github_org_id: 500, name: "acme" }]);
  assert.deepEqual(await rows("SELECT installation_id, repo_selection FROM installations"), [
    { installation_id: 10, repo_selection: "selected" },
  ]);
  assert.deepEqual(await rows("SELECT github_user_id, role FROM org_members ORDER BY github_user_id"), [
    { github_user_id: 1, role: "admin" },
    { github_user_id: 2, role: "member" },
  ]);
});

test("drops a member who left", async () => {
  await install(10);
  members = [];
  await install(10);
  assert.deepEqual(await rows("SELECT github_user_id FROM org_members"), [{ github_user_id: 1 }]);
});

test("records nothing for another user's, a personal, or an unauthenticated installation", async () => {
  for (const response of [await install(99), await install(11), await install(10, "")]) assert.equal(response.status, 303);
  assert.deepEqual(await rows("SELECT * FROM organizations"), []);
});

test("keeps the installation when members can't be read", async () => {
  membersForbidden = true;
  assert.equal((await install(10)).status, 303);
  assert.equal((await rows("SELECT * FROM installations")).length, 1);
  assert.deepEqual(await rows("SELECT * FROM org_members"), []);
});

test("the dashboard says which repositories come from an organization", async () => {
  const response = await worker.dispatchFetch(origin + "/api/dashboard", {
    headers: { Cookie: "__Host-contexa_session=ada" },
  });
  const { repositories } = await response.json();
  assert.deepEqual(
    repositories.items.map(({ name, source, org }) => ({ name, source, org })),
    [
      { name: "acme/app", source: "org", org: { id: 500, name: "acme" } },
      { name: "ada/app", source: "personal", org: null },
    ],
  );
});
