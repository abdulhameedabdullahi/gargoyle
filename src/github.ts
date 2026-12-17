// GitHub REST (and one GraphQL mutation) for the Warden's pull requests. Gargoyle never merges.

export interface PullRequest {
  number: number;
  url: string;
  nodeId: string;
  draft: boolean;
}

/** What the Warden needs from GitHub; tests swap in an in-memory fake. */
export interface PullRequests {
  findOpen(branch: string): Promise<PullRequest | undefined>;
  createDraft(input: { title: string; head: string; base: string; body: string }): Promise<PullRequest>;
  markReady(pr: PullRequest | { nodeId: string; number: number }): Promise<void>;
  close(prNumber: number): Promise<void>;
  comment(prNumber: number, body: string): Promise<void>;
}

export class GitHubApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class GitHubClient implements PullRequests {
  readonly owner: string;
  readonly repo: string;

  constructor(
    private readonly token: string,
    /** "owner/repo" */
    readonly fullName: string,
    private readonly baseUrl = "https://api.github.com",
  ) {
    const [owner, repo] = fullName.split("/");
    if (!owner || !repo) throw new Error(`GITHUB_TARGET_REPO must be owner/repo, got "${fullName}"`);
    this.owner = owner;
    this.repo = repo;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(this.baseUrl + path, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "gargoyle",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (response.ok) return (response.status === 204 ? undefined : await response.json()) as T;

      const text = (await response.text()).slice(0, 500);
      const rateLimited = response.status === 429 || (response.status === 403 && /rate limit/i.test(text));
      if ((rateLimited || response.status >= 500) && attempt < 5) {
        const retryAfter = Number(response.headers.get("retry-after"));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2000 * 2 ** attempt);
        continue;
      }
      throw new GitHubApiError(`GitHub ${method} ${path} returned ${response.status}: ${text}`, response.status);
    }
  }

  private toPr(raw: any): PullRequest {
    return { number: raw.number, url: raw.html_url, nodeId: raw.node_id, draft: Boolean(raw.draft) };
  }

  async findOpen(branch: string): Promise<PullRequest | undefined> {
    const head = encodeURIComponent(`${this.owner}:${branch}`);
    const list = await this.request<any[]>("GET", `/repos/${this.owner}/${this.repo}/pulls?state=open&head=${head}`);
    return list[0] ? this.toPr(list[0]) : undefined;
  }

  async createDraft(input: { title: string; head: string; base: string; body: string }): Promise<PullRequest> {
    return this.toPr(await this.request("POST", `/repos/${this.owner}/${this.repo}/pulls`, { ...input, draft: true }));
  }

  async markReady(pr: { nodeId: string }): Promise<void> {
    const result = await this.request<{ errors?: { message: string }[] }>("POST", "/graphql", {
      query: "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }",
      variables: { id: pr.nodeId },
    });
    if (result?.errors?.length) throw new GitHubApiError(`GitHub GraphQL: ${result.errors.map((e) => e.message).join("; ")}`, 200);
  }

  async close(prNumber: number): Promise<void> {
    await this.request("PATCH", `/repos/${this.owner}/${this.repo}/pulls/${prNumber}`, { state: "closed" });
  }

  async comment(prNumber: number, body: string): Promise<void> {
    await this.request("POST", `/repos/${this.owner}/${this.repo}/issues/${prNumber}/comments`, { body });
  }
}

/** Does a git remote URL point at owner/repo on GitHub (https or ssh)? */
export function remoteIsRepo(url: string, fullName: string): boolean {
  const match = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return !!match && `${match[1]}/${match[2]}`.toLowerCase() === fullName.toLowerCase();
}

/** Git config, passed through the environment (not argv), that authenticates https pushes to GitHub. */
export function gitAuthEnv(token: string | undefined): Record<string, string> | undefined {
  if (!token) return undefined;
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
}
