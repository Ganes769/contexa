// Jira is optional, so these secrets are not in wrangler.jsonc's `secrets.required`
// (a deploy would fail without them). Without them the Jira features report "not configured".
interface Env {
	JIRA_CLIENT_ID?: string;
	JIRA_CLIENT_SECRET?: string;
}
