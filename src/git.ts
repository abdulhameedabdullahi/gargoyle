import { execFile } from "node:child_process";

export class GitError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
  ) {
    super(message);
  }
}

/** A git repository driven through execFile: no shell parses any argument. */
export class Git {
  constructor(readonly cwd: string) {}

  run(
    args: string[],
    options: { allowFail?: boolean; env?: Record<string, string> } = {},
  ): Promise<{ stdout: string; stderr: string; code: number }> {
    // Never stop to ask for credentials: an unattended run would hang.
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", ...options.env };
    return new Promise((resolve, reject) => {
      execFile("git", args, { cwd: this.cwd, env, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        if (code !== 0 && !options.allowFail) {
          reject(new GitError(`git ${args.join(" ")} failed (${code}): ${stderr.trim() || stdout.trim()}`, code));
        } else {
          resolve({ stdout, stderr, code });
        }
      });
    });
  }

  async out(args: string[]): Promise<string> {
    return (await this.run(args)).stdout.trim();
  }

  async currentBranch(): Promise<string> {
    return this.out(["rev-parse", "--abbrev-ref", "HEAD"]);
  }

  async branchExists(branch: string): Promise<boolean> {
    return (await this.run(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { allowFail: true })).code === 0;
  }

  async refExists(ref: string): Promise<boolean> {
    return (await this.run(["rev-parse", "--verify", "--quiet", ref], { allowFail: true })).code === 0;
  }

  async remoteUrl(remote = "origin"): Promise<string | undefined> {
    const { stdout, code } = await this.run(["remote", "get-url", remote], { allowFail: true });
    return code === 0 ? stdout.trim() : undefined;
  }

  /** The commit a remote branch points at, or undefined when the branch is not there. */
  async remoteBranchSha(branch: string, remote = "origin", env?: Record<string, string>): Promise<string | undefined> {
    const { stdout } = await this.run(["ls-remote", "--heads", remote, `refs/heads/${branch}`], { env });
    return stdout.trim().split(/\s+/)[0] || undefined;
  }

  /** Paths with uncommitted changes, untracked files included (ignored files are not). */
  async changedFiles(): Promise<string[]> {
    // Not trimmed: each entry starts with a two-letter status whose first letter may be a space.
    const { stdout: status } = await this.run(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    if (!status) return [];
    const entries = status.split("\0").filter(Boolean);
    const files: string[] = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      files.push(entry.slice(3));
      if (entry[0] === "R" || entry[0] === "C") i++; // a rename is followed by its source path
    }
    return files;
  }

  /** Throw away uncommitted changes to tracked files and untracked, non-ignored files. */
  async discardChanges(): Promise<void> {
    await this.run(["reset", "--hard", "--quiet"]);
    await this.run(["clean", "-fd", "--quiet"]);
  }

  /** The newest commit in base..branch whose message has `Gargoyle-Case: <caseId>` and the given attempt. */
  async findCaseCommit(base: string, branch: string, caseId: string, attempt: number): Promise<string | undefined> {
    const log = await this.out(["log", `${base}..${branch}`, "--format=%H%x00%B%x01"]);
    for (const entry of log.split("\x01")) {
      const [sha, body = ""] = entry.trim().split("\0");
      if (sha && body.includes(`Gargoyle-Case: ${caseId}`) && body.includes(`Gargoyle-Attempt: ${attempt}`)) return sha;
    }
    return undefined;
  }
}
