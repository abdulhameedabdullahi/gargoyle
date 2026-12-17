// The Warden: builds and tests the fix, pushes it, opens a draft PR, and holds it until the
// SonarQube quality gate passes. Plain code, no model. It never merges.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { HarnessHandle } from "@future-agi/omega-sdk";
import type { Case, CaseStore } from "../cases.js";
import type { Git } from "../git.js";
import type { PullRequests } from "../github.js";
import type { NpmRun } from "../npm.js";
import type { PatrolLog } from "../patrol-log.js";
import type { GateStatus, PullRequestAnalysis } from "../sonar.js";
import { MAX_ATTEMPTS } from "./vigilante.js";

export const WARDEN = "warden";

export interface WardenDeps {
  repoPath: string;
  git: Git;
  baseBranch: string;
  /** Refuses to push unless the clone's origin is the target repo, so the original is never touched. */
  remoteAllowed: (url: string) => boolean;
  /** Extra git environment for pushing (the GitHub token, passed outside argv). */
  pushEnv?: Record<string, string>;
  github: PullRequests;
  sonar: {
    pullRequestAnalysis(pr: number): Promise<PullRequestAnalysis | undefined>;
    qualityGate(pr: number): Promise<GateStatus>;
  };
  /** npm argument lists run in order, e.g. [["run", "build", "--if-present"], ["run", "test", "--if-present"]]. */
  checks: string[][];
  npm: (args: string[], cwd: string, signal?: AbortSignal) => Promise<NpmRun>;
  store: CaseStore;
  log: PatrolLog;
  gateTimeoutMs?: number;
  pollMs?: number;
}

export type WardenResult =
  | { status: "ready" | "review"; caseId: string; prUrl: string }
  | { status: "sent-back" | "escalated"; caseId: string; reason: string }
  | { status: "pending"; caseId: string; reason: string }
  | { status: "idle" };

export const DEFAULT_CHECKS = [
  ["run", "build", "--if-present"],
  ["run", "test", "--if-present"],
];

/** `TARGET_CHECKS="run build --if-present; run test --if-present"` -> npm argument lists. */
export function parseChecks(value: string | undefined): string[][] {
  if (!value?.trim()) return DEFAULT_CHECKS;
  return value
    .split(";")
    .map((check) => check.trim().split(/\s+/).filter(Boolean))
    .filter((args) => args.length > 0);
}

export function describeGate(gate: GateStatus): string {
  const failing = gate.conditions.filter((c) => c.status === "ERROR");
  if (failing.length === 0) return `Quality gate ${gate.status}.`;
  return failing
    .map((c) => `- ${c.metricKey} = ${c.actualValue ?? "?"} (must be ${c.comparator ?? ""} ${c.errorThreshold ?? ""})`.trimEnd())
    .join("\n");
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });

/** npm init's placeholder test script fails on purpose; running it would fail every fix. */
async function hasPlaceholderTest(repoPath: string): Promise<boolean> {
  try {
    const pkg = JSON.parse(await readFile(path.join(repoPath, "package.json"), "utf8"));
    return /no test specified/i.test(pkg.scripts?.test ?? "");
  } catch {
    return false;
  }
}

/** Install when needed, then run every check. Returns the failure, or undefined when all pass. */
async function runChecks(record: Case, deps: WardenDeps, base: string, signal?: AbortSignal): Promise<string | undefined> {
  const { repoPath, git, log } = deps;
  const steps: string[][] = [];
  if (existsSync(path.join(repoPath, "package-lock.json"))) {
    const lockChanged = (await git.out(["diff", "--name-only", `${base}...HEAD`, "--", "package-lock.json"])) !== "";
    if (lockChanged || !existsSync(path.join(repoPath, "node_modules"))) steps.push(["ci", "--no-audit", "--no-fund"]);
  }
  const placeholder = await hasPlaceholderTest(repoPath);
  for (const check of deps.checks) {
    if (placeholder && check.includes("test")) {
      log.write({ agent: WARDEN, step: "check", caseId: record.caseId, result: "skipped npm test: package.json has npm's placeholder test script" });
      continue;
    }
    steps.push(check);
  }

  for (const args of steps) {
    const run = await deps.npm(args, repoPath, signal);
    const label = `npm ${args.join(" ")}`;
    log.write({ agent: WARDEN, step: "check", caseId: record.caseId, result: `${label}: ${run.code === 0 ? "passed" : run.timedOut ? "timed out" : `failed (${run.code})`}` });
    if (run.code !== 0) return `\`${label}\` ${run.timedOut ? "timed out" : `failed with exit code ${run.code}`}. Last output:\n${run.tail.slice(-1500)}`;
  }
  return undefined;
}

/** A failed check or gate: one more attempt for the Vigilante, or close the PR and escalate. */
async function fail(record: Case, deps: WardenDeps, kind: "checks" | "gate", detail: string, gate?: GateStatus): Promise<WardenResult> {
  const { store, github, log } = deps;
  const headline = kind === "gate" ? "The SonarQube quality gate failed" : "The build or tests failed";

  if (record.attempts < MAX_ATTEMPTS) {
    if (record.prNumber) {
      await github.comment(record.prNumber, `${headline} on ${record.commitSha?.slice(0, 7)}. Gargoyle is asking Tirion for one more attempt.`);
    }
    await store.transition(record, "FIXING", WARDEN, `${headline.toLowerCase()}; sent back to the Vigilante`, {
      failure: `${headline}:\n${detail}`,
      ...(gate ? { gate } : {}),
    });
    log.write({ agent: WARDEN, step: "send-back", caseId: record.caseId, result: `${headline}; attempt ${record.attempts + 1} of ${MAX_ATTEMPTS} next` });
    return { status: "sent-back", caseId: record.caseId, reason: headline };
  }

  if (record.prNumber && record.prState !== "closed") {
    await github.comment(record.prNumber, `${headline} again after ${record.attempts} attempts. Closing this draft; the case is escalated to a human.`);
    await github.close(record.prNumber);
  }
  const reason = `${headline} after ${record.attempts} attempts.`;
  await store.transition(record, "ESCALATED", WARDEN, reason, {
    outcome: "failed",
    failure: `${headline}:\n${detail}`,
    ...(gate ? { gate } : {}),
    ...(record.prNumber ? { prState: "closed" as const } : {}),
  });
  log.write({ agent: WARDEN, step: "escalate", caseId: record.caseId, result: reason });
  return { status: "escalated", caseId: record.caseId, reason };
}

function prBody(record: Case): string {
  return [
    `Gargoyle found this overnight and Tirion wrote the fix. A human merges; Gargoyle never does.`,
    "",
    `| | |`,
    `| --- | --- |`,
    `| Case | \`${record.caseId}\` |`,
    `| Source | ${record.source} |`,
    `| Rule | \`${record.rule}\` |`,
    `| File | \`${record.file ?? "-"}\`${record.line ? ` line ${record.line}` : ""} |`,
    `| Severity | ${record.severity} |`,
    `| Triage | ${record.classification}: ${record.reason ?? ""} |`,
    "",
    `> ${record.message}`,
    "",
    record.classification === "investigate"
      ? "This case was triaged as **needs investigation**, so the PR stays a draft for review even if the quality gate passes."
      : "This PR stays a draft until the SonarQube quality gate passes on it.",
  ].join("\n");
}

/** Verify one case: VERIFYING in; PR_READY, back to FIXING, ESCALATED, or still VERIFYING (pending) out. */
export async function verifyCase(input: Case, deps: WardenDeps, signal?: AbortSignal): Promise<WardenResult> {
  const { git, store, log, github } = deps;
  let record = input;
  if (!record.branch || !record.commitSha) {
    return fail(record, deps, "checks", "The case reached the Warden without a branch or commit.");
  }
  const branch = record.branch;
  const commitSha = record.commitSha;
  if (record.history.at(-1)?.agent === WARDEN) {
    log.write({ agent: WARDEN, step: "resume", caseId: record.caseId, result: `RESUMED case ${record.caseId} at step VERIFYING` });
  }

  // 1. Build and tests, unless they already passed on this commit.
  const base = (await git.refExists(`refs/remotes/origin/${deps.baseBranch}`)) ? `origin/${deps.baseBranch}` : deps.baseBranch;
  if (record.checkedSha !== commitSha) {
    if ((await git.changedFiles()).length > 0 && (await git.currentBranch()) !== branch) {
      throw new Error("The target clone has uncommitted changes on another branch; refusing to switch.");
    }
    await git.run(["checkout", "--quiet", branch]);
    const head = await git.out(["rev-parse", "HEAD"]);
    if (head !== commitSha) {
      return fail(record, deps, "checks", `Branch ${branch} is at ${head.slice(0, 7)}, not the fix commit ${commitSha.slice(0, 7)}.`);
    }
    const failure = await runChecks(record, deps, base, signal);
    if (failure) return fail(record, deps, "checks", failure);
    record = await store.transition(record, "VERIFYING", WARDEN, "build and tests passed", { checkedSha: commitSha });
  }

  // 2. Push, unless the remote branch already has this commit.
  const origin = await git.remoteUrl();
  if (!origin || !deps.remoteAllowed(origin)) {
    throw new Error(`Refusing to push: origin (${origin ?? "none"}) is not the configured target repo.`);
  }
  if ((await git.remoteBranchSha(branch, "origin", deps.pushEnv)) !== commitSha) {
    await git.run(["push", "--quiet", "origin", `${commitSha}:refs/heads/${branch}`], { env: deps.pushEnv });
    record = await store.transition(record, "VERIFYING", WARDEN, `pushed ${commitSha.slice(0, 7)}`, { pushedAt: new Date().toISOString() });
    log.write({ agent: WARDEN, step: "push", caseId: record.caseId, result: `${branch} at ${commitSha.slice(0, 7)}` });
  }

  // 3. A draft PR, reusing one already open for this branch.
  if (!record.prNumber || record.prState === "closed") {
    const pr =
      (await github.findOpen(branch)) ??
      (await github.createDraft({
        title: `Gargoyle: fix ${record.rule} in ${record.file ?? "dependencies"}`,
        head: branch,
        base: deps.baseBranch,
        body: prBody(record),
      }));
    record = await store.transition(record, "VERIFYING", WARDEN, `draft PR #${pr.number}`, {
      prNumber: pr.number,
      prUrl: pr.url,
      prNodeId: pr.nodeId,
      prState: pr.draft ? "draft" : "ready",
    });
    log.write({ agent: WARDEN, step: "pr", caseId: record.caseId, result: `draft PR #${pr.number} ${pr.url}` });
  }
  const prNumber = record.prNumber!;

  // 4. Wait for SonarQube to analyse this push.
  const pushedAt = Date.parse(record.pushedAt ?? record.updatedAt);
  const deadline = Date.now() + (deps.gateTimeoutMs ?? 20 * 60_000);
  log.write({ agent: WARDEN, step: "gate", caseId: record.caseId, result: `waiting for SonarQube to analyse PR #${prNumber}` });
  let analysed = false;
  while (!signal?.aborted) {
    const analysis = await deps.sonar.pullRequestAnalysis(prNumber);
    if (analysis) {
      analysed = analysis.commitSha ? analysis.commitSha === commitSha : Date.parse(analysis.analysisDate) >= pushedAt - 5_000;
      if (analysed) break;
    }
    if (Date.now() >= deadline) break;
    await sleep(deps.pollMs ?? 30_000, signal);
  }
  if (!analysed) {
    const reason = `SonarQube has not analysed PR #${prNumber} yet; the case is revisited later.`;
    await store.transition(record, "VERIFYING", WARDEN, "gate pending");
    log.write({ agent: WARDEN, step: "gate", caseId: record.caseId, result: "pending" });
    return { status: "pending", caseId: record.caseId, reason };
  }

  // 5. The gate decides.
  const gate = await deps.sonar.qualityGate(prNumber);
  log.write({ agent: WARDEN, step: "gate", caseId: record.caseId, result: `quality gate ${gate.status}` });
  if (gate.status !== "OK") return fail(record, deps, "gate", describeGate(gate), gate);

  if (record.classification === "safe") {
    if (record.prState !== "ready") await github.markReady({ nodeId: record.prNodeId!, number: prNumber });
    await github.comment(prNumber, `The SonarQube quality gate passed on ${commitSha.slice(0, 7)}. Ready for a human to review and merge.`);
    await store.transition(record, "PR_READY", WARDEN, "quality gate passed; PR ready", { gate, outcome: "fixed", prState: "ready", failure: undefined });
    log.write({ agent: WARDEN, step: "ready", caseId: record.caseId, result: `PR #${prNumber} ready for review` });
    return { status: "ready", caseId: record.caseId, prUrl: record.prUrl! };
  }

  await github.comment(prNumber, `The SonarQube quality gate passed on ${commitSha.slice(0, 7)}, but this case needs investigation, so the PR stays a draft. Please review it closely.`);
  await store.transition(record, "PR_READY", WARDEN, "quality gate passed; draft kept for review", { gate, outcome: "fixed", failure: undefined });
  log.write({ agent: WARDEN, step: "ready", caseId: record.caseId, result: `PR #${prNumber} passed the gate; kept as a draft for review` });
  return { status: "review", caseId: record.caseId, prUrl: record.prUrl! };
}

/** Close PRs left open by cases the Vigilante escalated (for example, a second Tirion attempt failed). */
export async function closeEscalatedPrs(deps: WardenDeps): Promise<number> {
  let closed = 0;
  for (const record of await deps.store.list()) {
    if (record.state !== "ESCALATED" || !record.prNumber || record.prState === "closed") continue;
    await deps.github.comment(record.prNumber, `This case was escalated to a human: ${record.history.at(-1)?.note ?? "see the case file"}. Closing the draft.`);
    await deps.github.close(record.prNumber);
    await deps.store.save({ ...record, prState: "closed", updatedAt: new Date().toISOString() });
    deps.log.write({ agent: WARDEN, step: "close", caseId: record.caseId, result: `closed draft PR #${record.prNumber}` });
    closed++;
  }
  return closed;
}

/** The case that has waited longest: a pending gate check moves to the back of the line. */
export async function nextVerifying(store: CaseStore): Promise<Case | undefined> {
  return (await store.list())
    .filter((c) => c.state === "VERIFYING")
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))[0];
}

/** The Warden as an Omega agent process: one case per start(). */
export function defineWarden(
  harness: HarnessHandle,
  deps: WardenDeps,
  options: { caseId?: string; maxWallMs?: number } = {},
) {
  const maxWallMs = options.maxWallMs ?? (deps.gateTimeoutMs ?? 20 * 60_000) + 30 * 60_000;
  return harness.defineAgentProcess<WardenResult>({
    name: WARDEN,
    duty: "Build, test and push each fix, open a draft PR, and hold it until the SonarQube quality gate passes.",
    scopes: ["cases:write", "target:git", "github:pulls", "sonar:read"],
    budget: { maxWallMs },
    main: async (ctx) => {
      await closeEscalatedPrs(deps);
      const record = options.caseId ? await deps.store.get(options.caseId) : await nextVerifying(deps.store);
      if (!record || record.state !== "VERIFYING") return { status: "idle" } as const;
      const result = await verifyCase(record, deps, ctx.signal);
      ctx.memory.append({ text: `${result.status} ${record.caseId}`, data: { ...result } }, { kind: "observe", tags: ["verify"] });
      return result;
    },
  });
}
