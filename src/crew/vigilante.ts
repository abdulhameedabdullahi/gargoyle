// The Vigilante: creates a branch and asks Tirion to fix exactly one finding, then commits the fix.
// Gargoyle does all the git work; Tirion only edits files. Every outside effect checks before acting,
// so a restart after a crash reuses the branch and commit it already made.
import path from "node:path";
import type { HarnessHandle } from "@future-agi/omega-sdk";
import { caseFileName, type Case, type CaseStore } from "../cases.js";
import type { Git } from "../git.js";
import type { PatrolLog } from "../patrol-log.js";
import { routeName, runTirion, tirionSessionId, type TirionConfig, type TirionRun } from "../tirion.js";

export const VIGILANTE = "vigilante";
export const MAX_ATTEMPTS = 2;

export interface VigilanteDeps {
  repoPath: string;
  git: Git;
  /** The branch fixes start from, e.g. "main". */
  baseBranch: string;
  /** Where Tirion transcripts go (runs/tirion). */
  tirionLogDir: string;
  tirion: TirionConfig;
  store: CaseStore;
  log: PatrolLog;
}

export type VigilanteResult =
  | { status: "committed"; caseId: string; commitSha: string; reused: boolean }
  | { status: "escalated" | "failed"; caseId: string; reason: string }
  /** Every model route was out of quota: the case keeps its attempt and is retried later. */
  | { status: "deferred"; caseId: string; reason: string }
  | { status: "idle" };

const CREDENTIAL_RULES = new Set(["S2068", "S6418"]);

export function branchFor(record: Case): string {
  const key = record.caseId.slice(record.caseId.indexOf(":") + 1);
  return `gargoyle/${key.replace(/[^A-Za-z0-9._/-]+/g, "-").replace(/\/+/g, "-").replace(/^-+|-+$/g, "")}`;
}

/** The files a fix may touch. Anything else makes it a multi-file change, which goes to a human. */
export function allowedFiles(record: Case): string[] {
  if (record.source === "npm-audit") return ["package.json", "package-lock.json"];
  const files = record.file ? [record.file] : [];
  if (CREDENTIAL_RULES.has(record.rule.slice(record.rule.lastIndexOf(":") + 1))) files.push(".env.example");
  return files;
}

export function fixPrompt(record: Case, attempt: number): string {
  const allowed = allowedFiles(record);
  const lines: string[] = [];
  if (record.source === "npm-audit") {
    const d = record.details ?? {};
    const target = (d.fixPackage as string) ?? (d.package as string);
    lines.push(
      `Fix one npm audit finding in this repository: ${record.message}.`,
      `Upgrade ${target}${d.fixVersion ? ` to ${d.fixVersion}` : " to the lowest non-breaking version that fixes it"} with npm, so package.json and package-lock.json both change.`,
      "Do not make a major-version upgrade. Do not change any source file.",
    );
  } else {
    lines.push(
      `Fix exactly one SonarQube finding in this repository.`,
      `Rule: ${record.rule}`,
      `File: ${record.file}${record.line ? `, line ${record.line}` : ""}`,
      `Message: ${record.message}`,
      "Make the smallest change that resolves this finding and keeps behaviour the same.",
    );
    if (allowed.includes(".env.example")) {
      lines.push("Read the secret from an environment variable instead, and add that variable name, with no value, to .env.example.");
    }
  }
  if (attempt > 1 && (record.failure || record.gate)) {
    const failing = record.gate?.conditions.filter((c) => c.status === "ERROR") ?? [];
    lines.push(
      "",
      "Your previous fix for this finding is already committed, but it failed verification:",
      ...(record.failure
        ? [record.failure]
        : failing.map((c) => `- ${c.metricKey} = ${c.actualValue ?? "?"} (must be ${c.comparator ?? ""} ${c.errorThreshold ?? ""})`.trimEnd())),
      "Change the code so it passes, without undoing the fix.",
    );
  }
  lines.push(
    "",
    "Constraints:",
    `- Edit only: ${allowed.join(", ")}. Do not create, delete or edit any other file.`,
    "- Do not run git commands: do not commit, push, create branches or open pull requests.",
    "- Do not add new dependencies.",
    "- When done, reply with one sentence describing the change.",
  );
  return lines.join("\n");
}

/** The next case to work on: an interrupted or returned fix first, then a newly triaged one. */
export async function nextCase(store: CaseStore): Promise<Case | undefined> {
  const cases = await store.list();
  return cases.find((c) => c.state === "FIXING") ?? cases.find((c) => c.state === "TRIAGED");
}

async function prepareBranch(record: Case, deps: VigilanteDeps): Promise<{ branch: string; base: string }> {
  const { git, log } = deps;
  const branch = record.branch ?? branchFor(record);
  const current = await git.currentBranch();
  const dirty = await git.changedFiles();

  if (dirty.length > 0) {
    if (current !== branch) {
      throw new Error(`The target clone has uncommitted changes on ${current}; refusing to touch them.`);
    }
    await git.discardChanges();
    log.write({ agent: VIGILANTE, step: "discard", caseId: record.caseId, result: `discarded ${dirty.length} uncommitted file(s) from an interrupted attempt` });
  }

  await git.run(["fetch", "--quiet", "origin", deps.baseBranch], { allowFail: true });
  const base = (await git.refExists(`refs/remotes/origin/${deps.baseBranch}`)) ? `origin/${deps.baseBranch}` : deps.baseBranch;

  if (await git.branchExists(branch)) {
    if (current !== branch) await git.run(["checkout", "--quiet", branch]);
  } else {
    await git.run(["checkout", "--quiet", "-b", branch, base]);
    log.write({ agent: VIGILANTE, step: "branch", caseId: record.caseId, result: `created ${branch} from ${base}` });
  }
  return { branch, base };
}

async function escalate(record: Case, deps: VigilanteDeps, outcome: "escalated" | "failed", reason: string): Promise<VigilanteResult> {
  await deps.store.transition(record, "ESCALATED", VIGILANTE, reason, { outcome });
  deps.log.write({ agent: VIGILANTE, step: "escalate", caseId: record.caseId, result: reason });
  return { status: outcome, caseId: record.caseId, reason };
}

/** Fix one case: TRIAGED or FIXING in, VERIFYING (handed to the Warden) or ESCALATED out. */
export async function fixCase(input: Case, deps: VigilanteDeps, signal?: AbortSignal): Promise<VigilanteResult> {
  const { git, store, log } = deps;
  let record = input;

  // A fresh case, or one the Warden sent back after a failed gate, starts a new attempt.
  const returned = record.state === "FIXING" && record.commitSha !== undefined;
  if (record.state === "TRIAGED" || returned) {
    if (record.attempts >= MAX_ATTEMPTS) {
      return escalate(record, deps, "failed", `Still failing after ${record.attempts} attempts.`);
    }
    const attempt = record.attempts + 1;
    record = await store.transition(record, "FIXING", VIGILANTE, `attempt ${attempt}`, {
      attempts: attempt,
      branch: record.branch ?? branchFor(record),
      commitSha: undefined,
    });
  } else {
    log.write({ agent: VIGILANTE, step: "resume", caseId: record.caseId, result: `RESUMED case ${record.caseId} at step FIXING, attempt ${record.attempts}` });
  }

  const { branch, base } = await prepareBranch(record, deps);

  // Already committed before a crash? Reuse it instead of running Tirion again.
  const existing = await git.findCaseCommit(base, branch, record.caseId, record.attempts);
  if (existing) {
    await store.transition(record, "VERIFYING", VIGILANTE, `reused commit ${existing.slice(0, 7)}`, { commitSha: existing });
    log.write({ agent: VIGILANTE, step: "commit", caseId: record.caseId, result: `reused ${existing.slice(0, 7)} on ${branch}` });
    return { status: "committed", caseId: record.caseId, commitSha: existing, reused: true };
  }

  const logFile = path.join(deps.tirionLogDir, caseFileName(record.caseId).replace(/\.json$/, `-${record.attempts}.log`));
  record = await store.transition(record, "FIXING", VIGILANTE, "handed to Tirion", { tirionLog: path.relative(process.cwd(), logFile) });
  log.write({ agent: VIGILANTE, step: "tirion", caseId: record.caseId, result: `asking Tirion to fix ${record.rule} in ${record.file ?? "?"}` });

  const routes = deps.tirion.routes.length > 0 ? deps.tirion.routes : [{}];
  let run: TirionRun | undefined;
  for (const [index, route] of routes.entries()) {
    run = await runTirion(deps.tirion, {
      repoPath: deps.repoPath,
      prompt: fixPrompt(record, record.attempts),
      sessionId: tirionSessionId(record.caseId, record.attempts),
      logFile,
      route,
      signal,
    });
    log.write({ agent: VIGILANTE, step: "tirion", caseId: record.caseId, result: `${routeName(route)}: exit ${run.exitCode}${run.timedOut ? " (timed out)" : ""}${run.quotaExhausted ? " (quota)" : ""}${run.unresponsive ? " (unresponsive)" : ""}` });
    if (!run.quotaExhausted && !run.unresponsive) break;
    await git.discardChanges();
    const next = routes[index + 1];
    log.write({ agent: VIGILANTE, step: "model-switch", caseId: record.caseId, result: next ? `${routeName(route)} -> ${routeName(next)}` : `${routeName(route)} unavailable, no route left`, error: run.error });
  }
  if (!run || run.quotaExhausted || run.unresponsive) {
    const reason = `Every Tirion route is out of quota or unresponsive; retrying later. ${run?.error ?? ""}`.trim().slice(0, 300);
    await store.transition(record, "FIXING", VIGILANTE, "deferred: no model available");
    log.write({ agent: VIGILANTE, step: "defer", caseId: record.caseId, result: reason });
    return { status: "deferred", caseId: record.caseId, reason };
  }

  const changed = await git.changedFiles();
  const normalise = (file: string) => file.replace(/\\/g, "/");
  const allowed = new Set(allowedFiles(record).map(normalise));
  const outside = changed.map(normalise).filter((file) => !allowed.has(file));

  if (run.exitCode !== 0 || changed.length === 0 || outside.length > 0) {
    await git.discardChanges();
    if (outside.length > 0) {
      return escalate(record, deps, "escalated", `Tirion's fix touched files outside ${[...allowed].join(", ")}: ${outside.slice(0, 5).join(", ")}. Multi-file changes need a human.`);
    }
    const why = run.timedOut ? "Tirion timed out" : run.exitCode !== 0 ? `Tirion exited with ${run.exitCode}${run.error ? `: ${run.error.slice(0, 160)}` : ""}` : "Tirion made no change";
    return escalate(record, deps, "failed", `${why} (see ${record.tirionLog}).`);
  }

  await git.run(["add", "--", ...changed]);
  const message = [
    `gargoyle: fix ${record.rule} in ${record.file ?? "dependencies"}`,
    "",
    record.message,
    "",
    "Fix written by Tirion; committed by Gargoyle.",
    "",
    `Gargoyle-Case: ${record.caseId}`,
    `Gargoyle-Attempt: ${record.attempts}`,
  ].join("\n");
  await git.run(["commit", "--quiet", "--no-verify", "-m", message]);
  const sha = await git.out(["rev-parse", "HEAD"]);

  await store.transition(record, "VERIFYING", VIGILANTE, `committed ${sha.slice(0, 7)}`, { commitSha: sha });
  log.write({ agent: VIGILANTE, step: "commit", caseId: record.caseId, result: `${sha.slice(0, 7)} on ${branch} (${changed.join(", ")})` });
  return { status: "committed", caseId: record.caseId, commitSha: sha, reused: false };
}

/** The Vigilante as an Omega agent process: one case per start(), the next one in the queue. */
export function defineVigilante(
  harness: HarnessHandle,
  deps: VigilanteDeps,
  options: { caseId?: string; maxWallMs?: number } = {},
) {
  const maxWallMs = options.maxWallMs ?? (deps.tirion.timeoutSeconds * Math.max(1, deps.tirion.routes.length) + 300) * 1000;
  return harness.defineAgentProcess<VigilanteResult>({
    name: VIGILANTE,
    duty: "Ask Tirion to fix exactly one finding on a Gargoyle branch, and commit only an in-scope change.",
    scopes: ["cases:write", "target:git", "tirion:build"],
    budget: { maxWallMs },
    main: async (ctx) => {
      const record = options.caseId ? await deps.store.get(options.caseId) : await nextCase(deps.store);
      if (!record || !["TRIAGED", "FIXING"].includes(record.state)) return { status: "idle" } as const;
      const result = await fixCase(record, deps, ctx.signal);
      ctx.memory.append({ text: `${result.status} ${record.caseId}`, data: { ...result } }, { kind: "observe", tags: ["fix"] });
      return result;
    },
  });
}
