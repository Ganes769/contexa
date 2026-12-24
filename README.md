# contexa

An MCP server on Cloudflare Workers that explains the context behind code: why a file exists, what a pull request changed, and the history behind a topic. It reads from GitHub through a GitHub App and returns the evidence to the AI client (Claude, MCP Inspector, etc.), together with instructions for writing an explanation grounded in that evidence.

## Tool: `explain_context`

| Input | Required | Description |
|---|---|---|
| `query` | Yes | A PR (`12`, `PR 12`, `#12`), issue (`issue 12`, `issue #12`), GitHub issue or PR URL, file path (`src/index.ts`), or topic (`auth`) |
| `repo` | No | `repo` or `owner/repo`. Defaults to `GITHUB_ALLOWED_OWNER/GITHUB_ALLOWED_REPO` |
| `content` | No | Extra text, a diff or notes to consider |

What it fetches:

- **PR:** description, commits, changed files with patches, discussion and review comments.
- **Issue:** title, author, state, description and discussion.
- **File:** current content (first ~6,000 characters), recent commits and the PRs behind them.
- **Topic:** matching pull requests.

It can read any repository the GitHub App installation can access, plus public repositories.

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
MCP_API_KEY="<output of: openssl rand -hex 32>"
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

Every `/mcp` request must include `MCP_API_KEY`, in either of two ways:

- **Header:** `Authorization: Bearer <MCP_API_KEY>`, for Claude Code, curl and MCP Inspector.
- **URL:** `/mcp?key=<MCP_API_KEY>`, for claude.ai connectors, which can't send custom headers.

Requests without a valid key get `401 Unauthorized`. Treat a URL containing the key like a password: anyone who has it can read every repository the App can access. To rotate the key, run `npx wrangler secret put MCP_API_KEY` and update your clients.

The MCP endpoint uses API-key authentication. Clients that respond to a `401` by trying OAuth fail with errors like `Dynamic Client Registration rejected (HTTP 401)`. Send the key instead; see [Troubleshooting](#troubleshooting).

### GitHub sign-in for the web app

In the existing GitHub App settings, copy the **Client ID** and generate a **client secret**. Add these entries to the local Worker’s `.dev.vars`:

```dotenv
GITHUB_CLIENT_ID="your-client-id"
GITHUB_CLIENT_SECRET="your-client-secret"
```

Apply the local migrations with `npx wrangler d1 migrations apply contexa-db --local`, then run `npm run dev -- --local`. Open <http://localhost:8787/auth/github> to sign in. After GitHub redirects back, `GET /auth/session` returns the signed-in user’s ID and login.

A same-origin web app can link its sign-in button to `/auth/github`, call `GET /api/context?repo=owner/repo&query=PR%2012` with its session cookie, and sign out with `POST /auth/logout`. For a separate frontend dev server, proxy these routes through the Worker origin or serve the frontend on the same origin. The Worker stores the user token in D1 and sends the browser an HTTP-only session cookie. Repository reads use the signed-in user’s GitHub permissions. Sessions expire after eight hours or when the token expires, whichever comes first.

For deployment, register the HTTPS callback in the GitHub App and set `vars.GITHUB_CALLBACK_URL` in `wrangler.jsonc` to that exact URL ending in `/auth/github/callback`. Configure the client ID and secret on the deployed Worker and apply the D1 migrations before enabling sign-in.

## Run locally

```bash
npm run dev -- --local
```

The checked-in D1 binding has `remote: true`. Use `--local` for an isolated local database. Plain `npm run dev` uses the remote database.

The server runs at `http://localhost:8787/mcp`. Print a URL with your key:

```bash
echo "http://localhost:8787/mcp?key=$(grep '^MCP_API_KEY=' .dev.vars | cut -d= -f2- | tr -d '"')"
```

## Testing

Run `npm test` to build the Worker and test signed deliveries, updates, deletions, MCP access and fallback behavior with local Miniflare, temporary D1 storage and a simulated GitHub API. The suite uses generated credentials and needs no GitHub or Cloudflare account.

### MCP Inspector

1. Start the server with `npm run dev -- --local`.
2. In another terminal, run:

   ```bash
   npx @modelcontextprotocol/inspector
   ```

3. In the Inspector, set **Transport Type** to **Streamable HTTP**.
4. Send the key, using one of these:
   - **URL:** paste the full URL from the command above, e.g. `http://localhost:8787/mcp?key=...`.
   - **Header:** keep the URL as `http://localhost:8787/mcp`. Under **Authentication**, set **Header Name** to `Authorization` and **Bearer Token** to your `MCP_API_KEY`.
5. Click **Connect**, open **Tools → List Tools**, choose `explain_context`, enter a `query` such as `PR 1`, and click **Run Tool**.

A successful connection shows `POST /mcp` with status 200 in the requests list, and no `Discovery` or `Registration` requests.

### curl

```bash
KEY=$(grep '^MCP_API_KEY=' .dev.vars | cut -d= -f2- | tr -d '"')
call() {
  curl -sS --compressed "http://localhost:8787/mcp?key=$KEY" \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -d "$1"
}

# List tools
call '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'

# Explain a PR in the default repo
call '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"explain_context","arguments":{"query":"PR 1"}}}'

# Explain an issue in the default repo
call '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"explain_context","arguments":{"query":"issue 12"}}}'

# Explain a file in another repo
call '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"explain_context","arguments":{"query":"README.md","repo":"another-repo"}}}'

# Search a topic
call '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"explain_context","arguments":{"query":"auth"}}}'
```

A missing PR or repository returns `isError: true` with "not found, or the GitHub App can't access that repository". A missing or wrong key returns `401 Unauthorized`.

### Claude Code

With `npm run dev -- --local` running:

```bash
claude mcp add --transport http contexa-local http://localhost:8787/mcp \
  --header "Authorization: Bearer $(grep '^MCP_API_KEY=' .dev.vars | cut -d= -f2- | tr -d '"')"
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
npx wrangler secret put MCP_API_KEY
npx wrangler secret put GITHUB_PRIVATE_KEY < ~/github-app-pkcs8.pem
npx wrangler secret put GITHUB_WEBHOOK_SECRET
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler d1 migrations apply contexa-db --remote

npm run deploy
```

`npx wrangler secret list` should show all nine names. Pushes and merges to `main` also deploy the Worker through `.github/workflows/deploy.yml`. Remote migrations are a separate step.

### Enable GitHub deliveries

1. Edit the [GitHub App registration](https://docs.github.com/en/apps/maintaining-github-apps/modifying-a-github-app-registration). Under **Webhook**, enable **Active** and enter `https://contexa.<your-subdomain>.workers.dev/webhooks/github` as the **Webhook URL**. Keep SSL verification enabled. Leave the MCP key out of this URL.
2. Set **Webhook secret** to the same value as the deployed `GITHUB_WEBHOOK_SECRET`. GitHub signs each delivery with [HMAC-SHA256](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries).
3. In **Permissions & events**, subscribe to the four events in the [connector table](#github-connector). Save the changes.
4. Check **Advanced → Recent Deliveries** for a successful ping and a real event. After fixing a failure, [redeliver the event](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks).

The endpoint returns `200` for a valid ping or processed event and `204` for an unrelated event or installation. Check the JSON payload for `400`, the signature and shared secret for `401`, the D1 binding and migrations for `500`, and the secret and installation settings for `503`. The connector rejects request bodies over 2 MiB with `413`.

### Connect claude.ai

1. **Settings → Connectors → Add custom connector**.
2. URL: `https://contexa.<your-subdomain>.workers.dev/mcp?key=<MCP_API_KEY>`. Leave the OAuth fields empty.
3. Start a new chat, enable the connector, and ask: "Use explain_context to explain PR 1".

If you change the URL or key, remove the connector and add it again.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `Dynamic Client Registration rejected (HTTP 401)`, or `/register` and `/.well-known/...` requests failing | The client didn't send the key and fell back to OAuth, which this server doesn't support. Add `?key=` to the URL or set the `Authorization` header, clear any saved OAuth state in the client, and connect again. In MCP Inspector, a private browser window or restarting the Inspector clears it. |
| `401 Unauthorized` with the key included | The key doesn't match the server's. Locally, restart `npm run dev` after editing `.dev.vars`. Deployed, set the secret again with `npx wrangler secret put MCP_API_KEY`. |
| `GitHub request failed (network error)` | `GITHUB_PRIVATE_KEY` is missing or not PKCS#8, or another GitHub variable is missing. |
| `not found, or the GitHub App can't access that repository` | The PR, file or repository doesn't exist, or the App isn't installed on that repository. |
| `Schema appears to be from zod 3` | Install zod 4: `npm install zod@^4.6.7`. |
| claude.ai connector asks you to sign in again | Its URL is missing `?key=`. Remove the connector and add it with the full URL. |
