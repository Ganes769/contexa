import type { Octokit } from "@octokit/rest";

/** Repositories whose branch names are checked, most recently pushed first. */
const MAX_REPOS = 10;
/** Matching branches whose pull requests and changes are loaded. */
const MAX_BRANCHES = 3;

/** Matches `PAY-1` however a branch spells it: `pay-1`, `PAY_01`, `feature/pay1-retries`. */
const branchPattern = (key: string) => {
	const dash = key.lastIndexOf("-");
	return new RegExp(`(^|[^a-z0-9])${key.slice(0, dash)}[-_]?0*${key.slice(dash + 1)}(?![0-9])`, "i");
};

async function reposToCheck(gh: Octokit, owner: string, repo: string) {
	const first = `${owner}/${repo}`;
	const { data } = await gh.rest.repos.listForAuthenticatedUser({ sort: "pushed", per_page: 100 });
	const others = data
		.map((r) => r.full_name)
		.filter((name) => name.toLowerCase().startsWith(owner.toLowerCase() + "/") && name.toLowerCase() !== first.toLowerCase());
	return [first, ...others].slice(0, MAX_REPOS);
}

/** What a branch holds: its pull requests, and its commits and files compared with the default branch. */
async function work(gh: Octokit, name: string, branch: string) {
	const [owner, repo] = name.split("/");
	const [prs, compare] = await Promise.allSettled([
		gh.rest.pulls.list({ owner, repo, head: `${owner}:${branch}`, state: "all", per_page: 10 }),
		gh.rest.repos.get({ owner, repo }).then(({ data }) =>
			gh.rest.repos.compareCommitsWithBasehead({ owner, repo, basehead: `${data.default_branch}...${branch}`, per_page: 30 }),
		),
	]);
	return {
		repo: name,
		branch,
		url: `https://github.com/${name}/tree/${branch.split("/").map(encodeURIComponent).join("/")}`,
		...(prs.status === "fulfilled" && {
			pull_requests: prs.value.data.map((p) => ({
				number: p.number,
				title: p.title,
				url: p.html_url,
				state: p.merged_at ? "merged" : p.state,
			})),
		}),
		...(compare.status === "fulfilled" && {
			unmerged_commits: compare.value.data.commits.map((c) => ({
				sha: c.sha.slice(0, 7),
				message: c.commit.message.slice(0, 300),
			})),
			changed_files: (compare.value.data.files ?? []).slice(0, 50).map((f) => ({ path: f.filename, status: f.status })),
		}),
	};
}

/**
 * Branches named after a Jira key. With `allRepos`, also checks the owner's other recently
 * pushed repositories. `searched` says where it looked, so "none" isn't read as "nowhere".
 */
export async function findBranches(gh: Octokit, key: string, owner: string, repo: string, allRepos: boolean) {
	const repos = allRepos ? await reposToCheck(gh, owner, repo).catch(() => [`${owner}/${repo}`]) : [`${owner}/${repo}`];
	const pattern = branchPattern(key);
	const results = await Promise.allSettled(
		repos.map(async (name) => {
			const [o, r] = name.split("/");
			const { data } = await gh.rest.repos.listBranches({ owner: o, repo: r, per_page: 100 });
			return data.filter((b) => pattern.test(b.name)).map((b) => ({ name, branch: b.name }));
		}),
	);
	const matches = results.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
	return {
		searched: repos.filter((_, i) => results[i].status === "fulfilled"),
		unreadable: repos.filter((_, i) => results[i].status === "rejected"),
		matches: await Promise.all(matches.slice(0, MAX_BRANCHES).map((m) => work(gh, m.name, m.branch))),
		...(matches.length > MAX_BRANCHES && { more: matches.slice(MAX_BRANCHES) }),
	};
}
