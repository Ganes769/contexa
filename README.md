# contexa

An MCP server on Cloudflare Workers that explains the context behind code: why a file exists, what a pull request changed, and the history behind a topic. It reads from GitHub through a GitHub App and returns the evidence to the AI client (Claude, MCP Inspector, etc.), together with instructions for writing an explanation grounded in that evidence.

## Install in Claude Code

```
/plugin marketplace add Ganes769/contexa
/plugin install contexa --marketplace Ganes769/contexa
```

This registers the Contexa MCP server automatically. Run `/mcp`, choose `contexa`, and authenticate with GitHub.

## Tool: `explain_context`

| Input | Required | Description |
|---|---|---|
| `query` | Yes | A PR (`12`, `PR 12`, `#12`), issue (`issue 12`, `issue #12`), GitHub issue or PR URL, file path (`src/index.ts`), lines of a file (see below), or topic (`auth`) |
| `repo` | No | `repo` or `owner/repo`. Defaults to `GITHUB_ALLOWED_OWNER/GITHUB_ALLOWED_REPO` |
| `content` | No | Extra text, a diff or notes to consider |

What it fetches:

- **PR:** description, commits, changed files with patches, discussion and review comments.
- **Issue:** title, author, state, description and discussion.
- **File:** current content (first ~6,000 characters), recent commits and the PRs behind them.
- **Lines** (`src/a.ts:40-45`, `src/a.ts:40`, `src/a.ts#L40-L45`, each optionally `@ref`, or a GitHub file link ending in `#L40-L45`; at most 200 lines): the code, who last changed each part, up to 6 earlier versions from the file's last 10 commits, and their PRs, review comments, closed issues and Jira tickets. Blame shows only the last change to a line, renames aren't followed, and commits whose diff GitHub omits are skipped. Jira keys from a PR's branch are known only for PRs the webhook saw since migration `0006`.
- **Topic:** matching pull requests.

It can read any repository the GitHub App installation can access, plus public repositories.

## Tool: `search_github`

Lists or searches one repository with the signed-in user's GitHub permissions, one page at a time. All inputs are optional.

| Input | Description |
|---|---|
| `query` | Words and GitHub search qualifiers (`login bug is:open author:alice`). Defaults to the most recently updated open PRs and issues. Required when `kind` is `code` |
| `repo` | `repo` or `owner/repo`. Defaults to `GITHUB_ALLOWED_OWNER/GITHUB_ALLOWED_REPO` |
| `kind` | `pr`, `issue` or `code`. Defaults to PRs and issues |
| `page_token` | `next_page_token` from the previous result |

## Jira connector

Each user links their own Jira Cloud account to their GitHub sign-in. Reads use that user's Jira and GitHub permissions, live; nothing from Jira is copied into D1 except the link and its tokens (`jira_links`).

- **A Jira key or issue URL** (`ABC-123`) in `explain_context`: every field including custom fields, comments, change history, work logs, issue and remote links, plus the GitHub branches named after the key (with their PRs and unmerged changes) and the pull requests, issues and commits that mention it. `PAY-01` is read as `PAY-1`. Unless `repo` is given, it searches `GITHUB_ALLOWED_OWNER`'s repositories, checking branch names in the default repository and up to 9 other recently pushed ones.
- **A PR, issue, file or topic:** the Jira issues whose keys appear in the branch, title, description, commit messages or comments are attached.
- **`search_jira`:** issues by JQL or text, or all projects, one page at a time.

Lists are bounded so a request stays within Worker limits (300 comments and 300 history entries for a single issue, 100 of each for attached issues, 3 attached issues). Truncation is marked in the result. Attachment names and links are returned, not file contents.

### Set up Jira

1. In the [Atlassian developer console](https://developer.atlassian.com/console/myapps/), create an **OAuth 2.0 integration**.
2. **Permissions:** add **Jira API** with the classic scopes `read:jira-work` and `read:jira-user`.
3. **Authorization:** set the callback URL to `https://contexa-web-alpha.vercel.app/auth/jira/callback`. An app has one callback URL, so use a second app for local dev with `http://localhost:8787/auth/jira/callback`.
4. **Distribution:** enable sharing if anyone other than you will connect.
5. Set the client ID and secret, and apply the migration:

   ```bash
   npx wrangler secret put JIRA_CLIENT_ID
   npx wrangler secret put JIRA_CLIENT_SECRET
   npx wrangler d1 migrations apply contexa-db --remote
   ```

   Locally, add `JIRA_CLIENT_ID` and `JIRA_CLIENT_SECRET` to `.dev.vars` and apply with `--local`.
6. Sign in on the website, then open `/auth/jira` there and approve. MCP clients signed in with the same GitHub account can then read Jira.

`GET /auth/jira/status` reports the link and `POST /auth/jira/disconnect` removes it. To revoke the grant itself, remove the app under your Atlassian account's connected apps.

## GitHub connector

The GitHub App sends signed JSON deliveries to `POST /webhooks/github`. The Worker stores the latest snapshot for each item in the `contexa_db` D1 binding. It accepts events only for `GITHUB_INSTALLATION_ID`. The owner and repo settings supply MCP defaults.

| GitHub App event | Payload name | Stored data |
|---|---|---|
| Pull request | `pull_request` | PR title, description, author, URL and open, closed or merged state in `prs` |
| Issues | `issues` | Issue details and state in `issues` |
| Issue comment | `issue_comment` | Issue and PR discussion in `github_comments` |
| Pull request review comment | `pull_request_review_comment` | Inline comments with file and line in `github_comments` |

Redeliveries and older updates do not overwrite newer snapshots. Deleting a comment clears its text. Deleting or transferring an issue clears its content and discussion in the source repository. D1 may contain private repository data, so restrict access to the database.

`explain_context` reads GitHub first. If a details or comments endpoint returns a 5xx error, the tool can use a matching snapshot. It checks the current repository ID and installation and requires live access to the thread. Snapshots include their timestamp and may be incomplete. Webhooks only capture events delivered after setup. Files and commits always come from GitHub.

## Setup

### 1. GitHub App

1. GitHub → **Settings → Developer settings → GitHub Apps → New GitHub App**.
2. For local web sign-in, set **Callback URL** to `http://localhost:8787/auth/github/callback`. Leave **Request user authorization (OAuth) during installation** unchecked. Enable the webhook [after deploying the Worker](#enable-github-deliveries).
3. **Repository permissions**, all **Read-only**: Contents, Pull requests, Issues, Metadata. Everything else: **No access**.

   To record organization installations, also set the **Organization permission** Members to **Read-only** and the **Setup URL** to `https://<your-site>/auth/github/installed`, then apply the D1 migrations.
4. Install the App on the repositories it should read. The number at the end of the installation page URL is the installation ID.
5. Generate a private key and convert it to PKCS#8, which Workers requires:

   ```bash
   openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt -in ~/Downloads/your-app.pem -out ~/github-app-pkcs8.pem
   ```

   The converted file starts with `-----BEGIN PRIVATE KEY-----`. Keep both key files out of this folder.

### 2. Local variables

Create `.dev.vars` in the project root. It is git-ignored; never commit it.

```bash
GITHUB_APP_ID="123456"
GITHUB_INSTALLATION_ID="12345678"
GITHUB_ALLOWED_OWNER="your-github-username"
GITHUB_ALLOWED_REPO="your-default-repo"
GITHUB_WEBHOOK_SECRET="<a separate output of: openssl rand -hex 32>"
```

Add the private key on a single line:

```bash
printf 'GITHUB_PRIVATE_KEY="%s"\n' "$(awk '{printf "%s\\n", $0}' ~/github-app-pkcs8.pem)" >> .dev.vars
```

Then install dependencies and generate types:

```bash
npm install
npx wrangler types
npx wrangler d1 migrations apply contexa-db --local
npm run type-check
```

## Authentication

`/mcp` accepts only GitHub sign-in (OAuth); there is no API key. Add the server by URL. The client opens a browser, you approve it and sign in with GitHub, and `explain_context` reads with your own GitHub permissions. A request without a token gets `401 Unauthorized` with a `WWW-Authenticate` header that points the client to `/.well-known/oauth-protected-resource/mcp`.

Because every read uses the signed-in user's token, `explain_context` answers from live GitHub data only. Webhook snapshots are still stored, but are never used for answers: the user might not be able to read what a snapshot holds.

### Connect with GitHub sign-in

The Worker is its own OAuth authorization server, using [`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider), and stores clients, grants and tokens in the `OAUTH_KV` namespace. It supports dynamic client registration at `/oauth/register`. Sign-in uses the same GitHub App client ID and secret as [web sign-in](#github-sign-in-for-the-web-app).

The public MCP URL is on the website, `https://contexa-web-alpha.vercel.app/mcp`. The website's `vercel.json` forwards `/mcp`, `/authorize`, `/oauth/*` and the two `/.well-known/oauth-*` documents to the Worker. The Worker handles requests that reach its own hostname as if they came to `MCP_URL`'s origin, so the issuer, the token audience and the sign-in cookies all belong to the website.

1. In the GitHub App settings, add these **Callback URLs** next to the web ones: `https://contexa-web-alpha.vercel.app/oauth/github/callback` and, for local dev, `http://localhost:8787/oauth/github/callback`.
2. `vars.MCP_URL` in `wrangler.jsonc` is the public MCP URL. Local dev always uses `http://localhost:8787/mcp`.
3. Connect a client by URL:
   - **Claude Code:** `claude mcp add --transport http contexa https://contexa-web-alpha.vercel.app/mcp`. Run `/mcp`, choose `contexa` and authenticate.
   - **claude.ai:** **Settings → Connectors → Add custom connector** with the URL `https://contexa-web-alpha.vercel.app/mcp`, then choose **Connect**.

The browser shows a Contexa page naming the app that asked. Choose **Allow and sign in with GitHub**, then approve on GitHub. The client then reads only the repositories your GitHub account can read. Its Contexa token lasts up to an hour and refreshes on its own. When GitHub's eight-hour user token is close to expiring, the Worker renews it during that refresh. If you revoke the App's access on GitHub, the client asks you to sign in again.

### GitHub sign-in for the web app

In the existing GitHub App settings, copy the **Client ID** and generate a **client secret**. Add these entries to the local Worker’s `.dev.vars`:

```dotenv
GITHUB_CLIENT_ID="your-client-id"
GITHUB_CLIENT_SECRET="your-client-secret"
```

Apply the local migrations with `npx wrangler d1 migrations apply contexa-db --local`, then run `npm run dev -- --local`. In the web app’s folder, run `npm run dev` too, open <http://localhost:5173> and choose **Sign in**. After GitHub redirects back, the Worker sends you to the web app’s `/dashboard`. `GET /auth/session` returns the signed-in user’s ID and login as JSON for the web app to read, and `GET /api/dashboard` returns their repositories, recent pull requests and issues, and connected AI apps.

A same-origin web app can link its sign-in button to `/auth/github`, call `GET /api/context?repo=owner/repo&query=PR%2012` with its session cookie, and sign out with `POST /auth/logout`. For a separate frontend dev server, proxy these routes through the Worker origin or serve the frontend on the same origin. The Worker stores the user token in D1 and sends the browser an HTTP-only session cookie. Repository reads use the signed-in user’s GitHub permissions. Sessions expire after eight hours or when the token expires, whichever comes first.

For deployment, register the HTTPS callback in the GitHub App and set `vars.GITHUB_CALLBACK_URL` in `wrangler.jsonc` to that exact URL ending in `/auth/github/callback`. Configure the client ID and secret on the deployed Worker and apply the D1 migrations before enabling sign-in.

## Run locally

```bash
npm run dev -- --local
```

The checked-in D1 binding has `remote: true`. Use `--local` for an isolated local database. Plain `npm run dev` uses the remote database.

The server runs at `http://localhost:8787/mcp`. Clients sign in with GitHub, as described in [Connect with GitHub sign-in](#connect-with-github-sign-in).

## Testing

Run `npm test` to build the Worker and test signed deliveries, updates, deletions, MCP sign-in and access with local Miniflare, temporary D1 storage and a simulated GitHub API. The suite uses generated credentials and needs no GitHub or Cloudflare account.

### MCP Inspector

1. Start the server with `npm run dev -- --local`.
2. In another terminal, run:

   ```bash
   npx @modelcontextprotocol/inspector
   ```

3. In the Inspector, set **Transport Type** to **Streamable HTTP** and the URL to `http://localhost:8787/mcp`.
4. Click **Connect** and sign in with GitHub in the browser window the Inspector opens.
5. Open **Tools → List Tools**, choose `explain_context`, enter a `query` such as `PR 1`, and click **Run Tool**.

### curl

`/mcp` needs an OAuth access token, which curl can't get on its own. Use MCP Inspector, or check discovery:

```bash
curl -si -X POST http://localhost:8787/mcp | grep -i www-authenticate
curl -s http://localhost:8787/.well-known/oauth-authorization-server
```

A missing PR or repository returns `isError: true` with "not found, or your GitHub account can't access that repository".

### Claude Code

With `npm run dev -- --local` running:

```bash
claude mcp add --transport http contexa-local http://localhost:8787/mcp
# In Claude Code, run /mcp, choose contexa-local and authenticate with GitHub.
claude mcp list   # contexa-local should show as connected
```

Start a new Claude Code conversation and ask, for example: "Use explain_context to explain PR 1".

## Deploy

Verify that `contexa_db` in `wrangler.jsonc` points to the intended database. Before the first deployment or a push to `main`, configure the secrets and apply the [D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/). Use a separate webhook secret for production.

```bash
npx wrangler secret put GITHUB_APP_ID
npx wrangler secret put GITHUB_INSTALLATION_ID
npx wrangler secret put GITHUB_ALLOWED_OWNER
npx wrangler secret put GITHUB_ALLOWED_REPO
npx wrangler secret put GITHUB_PRIVATE_KEY < ~/github-app-pkcs8.pem
npx wrangler secret put GITHUB_WEBHOOK_SECRET
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler d1 migrations apply contexa-db --remote

npm run deploy
```

`OAUTH_KV` in `wrangler.jsonc` must point to a KV namespace in your account. To make your own, run `npx wrangler kv namespace create contexa-oauth --binding OAUTH_KV` and put the printed ID in `wrangler.jsonc`.

`npx wrangler secret list` should show all eight names. Pushes and merges to `main` also deploy the Worker through `.github/workflows/deploy.yml`. Remote migrations are a separate step.

### Enable GitHub deliveries

1. Edit the [GitHub App registration](https://docs.github.com/en/apps/maintaining-github-apps/modifying-a-github-app-registration). Under **Webhook**, enable **Active** and enter `https://contexa.<your-subdomain>.workers.dev/webhooks/github` as the **Webhook URL**. Keep SSL verification enabled.
2. Set **Webhook secret** to the same value as the deployed `GITHUB_WEBHOOK_SECRET`. GitHub signs each delivery with [HMAC-SHA256](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries).
3. In **Permissions & events**, subscribe to the four events in the [connector table](#github-connector). Save the changes.
4. Check **Advanced → Recent Deliveries** for a successful ping and a real event. After fixing a failure, [redeliver the event](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks).

The endpoint returns `200` for a valid ping or processed event and `204` for an unrelated event or installation. Check the JSON payload for `400`, the signature and shared secret for `401`, the D1 binding and migrations for `500`, and the secret and installation settings for `503`. The connector rejects request bodies over 2 MiB with `413`.

### Connect claude.ai

1. **Settings → Connectors → Add custom connector**.
2. URL: `https://contexa-web-alpha.vercel.app/mcp`. Leave the OAuth fields empty.
3. Choose **Connect**, then **Allow and sign in with GitHub**, and approve on GitHub.
4. Start a new chat, enable the connector, and ask: "Use explain_context to explain PR 1 in owner/repo".

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| GitHub says `The redirect_uri is not associated with this application` during MCP sign-in | Add `https://contexa-web-alpha.vercel.app/oauth/github/callback` (or `http://localhost:8787/oauth/github/callback` locally) to the GitHub App's Callback URLs. See [Connect with GitHub sign-in](#connect-with-github-sign-in). |
| The client's sign-in ends with `server_error` and `GitHub sign-in failed: …` | GitHub refused the Worker's client credentials, or the code had expired. Check `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` on the Worker, then connect again. |
| `Couldn't connect` page after choosing Allow | The page was open for over ten minutes, was used already, or the browser lost its cookies. Start connecting again from the client. |
| `401 Unauthorized` | The request has no valid Contexa token. Sign in again from the client. Clients configured with the old `?key=` URL or `Authorization: Bearer <key>` header must be removed and added again by URL alone. |
| `GitHub request failed (network error)` | `GITHUB_PRIVATE_KEY` is missing or not PKCS#8, or another GitHub variable is missing. |
| `not found, or your GitHub account can't access that repository` | Signed in with GitHub: the PR, file or repository doesn't exist, or your account can't read it. For an organization's repositories, the GitHub App must also be installed there. |
| `Schema appears to be from zod 3` | Install zod 4: `npm install zod@^4.6.7`. |
| The client asks you to sign in again | The grant expired or GitHub access was revoked. Sign in again. |
