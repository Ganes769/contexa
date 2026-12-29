import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";
import { reply, webSession } from "./github-oauth";

/** The organization's row id, from its GitHub id. */
const orgRow = "(SELECT id FROM organizations WHERE github_org_id = ?)";

/**
 * `GET /auth/github/installed`: the GitHub App's setup URL, where GitHub sends someone after
 * they install the App or change its repositories. Records organization installations.
 */
export async function handleInstalled(request: Request, env: Env) {
  if (request.method !== "GET") return reply({ error: "Method not allowed" }, 405, { Allow: "GET" });
  const done = () => reply(null, 303, { Location: new URL("/dashboard", env.GITHUB_CALLBACK_URL).href });

  const id = Number(new URL(request.url).searchParams.get("installation_id"));
  // No id: a non-admin only requested the install. No session: the dashboard asks them to sign in.
  const session = await webSession(request, env);
  if (!id || !session) return done();

  try {
    // Anyone can call this URL with any installation_id, so only one GitHub lists for this user counts.
    const user = new Octokit({ auth: session.access_token });
    const installations = await user.paginate(user.rest.apps.listInstallationsForAuthenticatedUser, { per_page: 100 });
    const found = installations.find((item) => item.id === id);
    const account = found?.account;
    if (!found || !account || !("type" in account) || account.type !== "Organization") return done();

    const db = env.contexa_db;
    await db.batch([
      db
        .prepare(
          `INSERT INTO organizations (github_org_id, name, installed_at) VALUES (?, ?, unixepoch())
           ON CONFLICT (github_org_id) DO UPDATE SET name = excluded.name`,
        )
        .bind(account.id, account.login),
      db
        .prepare(
          `INSERT INTO installations (org_id, installation_id, repo_selection) VALUES (${orgRow}, ?, ?)
           ON CONFLICT (org_id) DO UPDATE SET installation_id = excluded.installation_id,
             repo_selection = excluded.repo_selection`,
        )
        .bind(account.id, id, found.repository_selection),
    ]);

    await backfillMembers(env, id, account.id, account.login);
  } catch (error) {
    // The App is installed on GitHub either way, so the user still goes on to the dashboard.
    console.error("Could not record installation", { status: (error as { status?: number }).status });
  }
  return done();
}

/** Stores the role of each org member who is signed in to Contexa. Needs the App's `Members: read`. */
async function backfillMembers(env: Env, installationId: number, githubOrgId: number, org: string) {
  const gh = new Octokit({
    authStrategy: createAppAuth,
    auth: {
      appId: env.GITHUB_APP_ID,
      privateKey: env.GITHUB_PRIVATE_KEY.replace(/\\n/g, "\n"),
      installationId,
    },
  });
  const list = (role: "admin" | "member") => gh.paginate(gh.rest.orgs.listMembers, { org, role, per_page: 100 });
  const [admins, members] = await Promise.all([list("admin"), list("member")]);
  const roles = new Map<number, string>([
    ...members.map((m) => [m.id, "member"] as const),
    ...admins.map((m) => [m.id, "admin"] as const),
  ]);

  const db = env.contexa_db;
  const { results } = await db
    .prepare("SELECT DISTINCT github_id FROM github_sessions WHERE expires_at > unixepoch()")
    .all<{ github_id: number }>();
  await db.batch([
    // Drop people who have left the org.
    db
      .prepare(
        `DELETE FROM org_members WHERE org_id = ${orgRow} AND github_user_id NOT IN (SELECT value FROM json_each(?))`,
      )
      .bind(githubOrgId, JSON.stringify([...roles.keys()])),
    ...results
      .filter(({ github_id }) => roles.has(github_id))
      .map(({ github_id }) =>
        db
          .prepare(
            `INSERT INTO org_members (org_id, github_user_id, role) VALUES (${orgRow}, ?, ?)
             ON CONFLICT (org_id, github_user_id) DO UPDATE SET role = excluded.role`,
          )
          .bind(githubOrgId, github_id, roles.get(github_id)),
      ),
  ]);
}
