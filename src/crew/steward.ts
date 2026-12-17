// The Steward: writes the Dawn Briefing from case files and the patrol log, then files each case as
// REPORTED. Every number is counted by code; no model writes any of it.
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { HarnessHandle } from "@future-agi/omega-sdk";
import { caseFileName, type Case, type CaseStore } from "../cases.js";
import type { PatrolEvent, PatrolLog } from "../patrol-log.js";

export const STEWARD = "steward";
const MAX_LINES = 8;

export interface StewardDeps {
  store: CaseStore;
  log: PatrolLog;
  /** The night's patrol log files, oldest first. */
  patrolLogs: string[];
  reportsDir: string;
  /** "BloodLine", or every district patrolled, for the opening line. */
  district: string | string[];
  /** District names by SonarQube project key: with more than one, each line says its district. */
  districtNames?: Record<string, string>;
  /** Values to blank out of everything written. */
  secrets: readonly string[];
  now?: Date;
}

export interface NightNumbers {
  runtimeMs: number;
  reviewed: number;
  verified: number;
  leftForYou: number;
  crashesSurvived: number;
  stillOnPatrol: number;
}

export interface Briefing {
  file: string;
  markdown: string;
  numbers: NightNumbers;
  reported: string[];
}

type LoggedEvent = PatrolEvent & { ts: string };

function readEvents(files: string[]): LoggedEvent[] {
  const events: LoggedEvent[] = [];
  for (const file of files) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        // A line cut short by a crash: skip it.
      }
    }
  }
  return events.sort((a, b) => a.ts.localeCompare(b.ts));
}

function localDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

const WORDS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"];
const count = (n: number) => WORDS[n] ?? String(n);
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** The last history entry before the Steward filed the case, so a rerun reads the same facts. */
function lastWork(record: Case) {
  return record.history.filter((h) => h.agent !== STEWARD).at(-1);
}

function finishedAs(record: Case): Case["state"] {
  return record.state === "REPORTED" ? (lastWork(record)?.state ?? record.state) : record.state;
}

function where(record: Case): string {
  return record.file ? `\`${record.file}\`${record.line ? `:${record.line}` : ""}` : "dependencies";
}

function place(district: string | string[]): string {
  const names = (Array.isArray(district) ? district : [district]).filter(Boolean);
  if (names.length <= 1) return `${names[0] ?? "home"} district`;
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)} districts`;
}

export function openingLine(district: string | string[], n: NightNumbers, troubles: number): string {
  const at = place(district);
  if (n.reviewed === 0 && troubles === 0) return `Good morning. A quiet night in the ${at}: not a single threat stirred.`;
  if (troubles > 0) return `Good morning. A long night in the ${at}, and not all of it went to plan.`;
  if (n.verified > 0) return `Good morning. The ${at} slept soundly; ${count(n.verified).toLowerCase()} ${plural(n.verified, "threat", "threats")} did not.`;
  return `Good morning. The ${at} ${at.endsWith("districts") ? "were" : "was"} restless, and some of it needs your eyes.`;
}

export function closingLine(n: NightNumbers): string {
  if (n.leftForYou > 0) {
    return `The city is a little safer than yesterday. ${count(n.leftForYou)} ${plural(n.leftForYou, "case awaits", "cases await")} you.`;
  }
  if (n.verified > 0) return "The city is a little safer than yesterday. Nothing awaits you but the merge button.";
  return "The gargoyle returns to its perch. Nothing awaits you.";
}

function capped(lines: string[], more: string): string[] {
  return lines.length <= MAX_LINES ? lines : [...lines.slice(0, MAX_LINES), `- ...and ${lines.length - MAX_LINES} more ${more}.`];
}

export async function writeBriefing(deps: StewardDeps): Promise<Briefing> {
  const now = deps.now ?? new Date();
  const date = localDate(now);
  const name = `dawn-${date}.md`;
  const file = path.join(deps.reportsDir, name);
  const redact = (text: string) => deps.secrets.reduce((out, secret) => out.split(secret).join("[redacted]"), text);

  const all = await deps.store.list();
  // Cases finished since the last briefing, plus any this briefing already took (a rerun after a crash).
  const reported = all.filter((c) => ((c.state === "PR_READY" || c.state === "ESCALATED") && !c.reportedIn) || c.reportedIn === name);
  const events = readEvents(deps.patrolLogs);
  const nightStart = events[0]?.ts ?? now.toISOString();

  const names = deps.districtNames ?? {};
  const multi = new Set(reported.map((c) => c.projectKey)).size > 1;
  const tag = (record: Case) => (multi ? `[${names[record.projectKey] ?? record.projectKey}] ` : "");
  const caseLink = (record: Case) => `cases/${encodeURIComponent(caseFileName(record.caseId))}`;
  const verified = reported.filter((c) => c.outcome === "fixed" && c.gate?.status === "OK");
  const forReview = verified.filter((c) => c.classification !== "safe" || c.prState !== "ready");
  const escalated = reported.filter((c) => finishedAs(c) === "ESCALATED");

  const resumed = events.filter((e) => typeof e.result === "string" && e.result.startsWith("RESUMED"));
  const switches = events.filter((e) => e.step === "model-switch");
  const deferrals = events.filter((e) => e.step === "defer");
  const sentBack = events.filter((e) => e.step === "send-back");
  const pending = events.filter((e) => e.step === "gate" && e.result === "pending");
  const errors = events.filter((e) => e.result === "error");
  const failedFixes = escalated.filter((c) => c.outcome === "failed");

  const numbers: NightNumbers = {
    runtimeMs: events.length ? Date.parse(events.at(-1)!.ts) - Date.parse(nightStart) : 0,
    reviewed: all.filter((c) => c.history.some((h) => h.agent === "detective" && h.at >= nightStart)).length,
    verified: verified.length,
    leftForYou: escalated.length + forReview.length,
    crashesSurvived: resumed.length,
    stillOnPatrol: all.filter((c) => ["DISCOVERED", "TRIAGED", "FIXING", "VERIFYING"].includes(c.state)).length,
  };

  const neutralised = capped(
    verified.map((c) => {
      const review = forReview.includes(c) ? " Draft, needs your review." : "";
      return `- ${tag(c)}\`${c.rule}\` in ${where(c)}: [PR #${c.prNumber}](${c.prUrl}), quality gate passed.${review} ([case](${caseLink(c)}))`;
    }),
    "in reports/cases/",
  );
  const desk = capped(
    escalated.map((c) => {
      const pr = c.prUrl ? ` [PR #${c.prNumber}](${c.prUrl}) (closed).` : "";
      return `- ${tag(c)}**${c.severity}** \`${c.rule}\` in ${where(c)}: ${lastWork(c)?.note ?? c.reason ?? "needs a human"}${pr} ([case](${caseLink(c)}))`;
    }),
    "in reports/cases/",
  );

  const wrong: string[] = [];
  if (failedFixes.length) {
    wrong.push(`- ${count(failedFixes.length)} ${plural(failedFixes.length, "fix", "fixes")} failed and went to your desk: ${failedFixes.map((c) => `[${c.rule}](${caseLink(c)})`).join(", ")}.`);
  }
  if (sentBack.length) wrong.push(`- ${count(sentBack.length)} ${plural(sentBack.length, "fix", "fixes")} failed the build, tests or quality gate and went back to Tirion for a second try.`);
  if (switches.length || deferrals.length) {
    wrong.push(`- Model quota ran short: ${switches.length} ${plural(switches.length, "switch", "switches")} to a backup model, ${deferrals.length} ${plural(deferrals.length, "case", "cases")} made to wait.`);
  }
  if (pending.length) wrong.push(`- SonarQube was slow: ${pending.length} gate ${plural(pending.length, "check", "checks")} timed out and ${plural(pending.length, "was", "were")} retried later.`);
  if (resumed.length) wrong.push(`- The patrol was interrupted and resumed ${count(resumed.length).toLowerCase()} ${plural(resumed.length, "time", "times")}; no finished step was repeated.`);
  if (errors.length) wrong.push(`- ${count(errors.length)} ${plural(errors.length, "error", "errors")} in the patrol log, for example: ${redact(String(errors[0]!.error ?? errors[0]!.step)).slice(0, 160)}`);
  if (numbers.stillOnPatrol) wrong.push(`- ${count(numbers.stillOnPatrol)} ${plural(numbers.stillOnPatrol, "case is", "cases are")} still in progress and will be picked up on the next patrol.`);

  const troubles = failedFixes.length + sentBack.length + errors.length + resumed.length;
  const markdown = [
    `# Dawn Briefing, ${date}`,
    "",
    `*${openingLine(deps.district, numbers, troubles)}*`,
    "",
    "## The night in numbers",
    "",
    "| | |",
    "| --- | --- |",
    `| On patrol | ${duration(numbers.runtimeMs)} |`,
    `| Findings reviewed | ${numbers.reviewed} |`,
    `| Fixes verified by the quality gate | ${numbers.verified} |`,
    `| Cases left for you | ${numbers.leftForYou} |`,
    `| Crashes survived | ${numbers.crashesSurvived} |`,
    "",
    "## Threats neutralised",
    "",
    ...(neutralised.length ? neutralised : ["None tonight. No fix is reported here unless its quality gate passed."]),
    "",
    "## On your desk",
    "",
    ...(desk.length ? desk : ["Nothing needs you."]),
    "",
    "## What went wrong",
    "",
    ...(wrong.length ? wrong : ["Nothing. Every step went as planned."]),
    "",
    `*${closingLine(numbers)}*`,
    "",
  ].join("\n");

  // Evidence first, then the briefing, then the case states: a crash part-way repeats safely.
  const evidenceDir = path.join(deps.reportsDir, "cases");
  await mkdir(evidenceDir, { recursive: true });
  for (const record of reported) {
    const filed: Case = { ...record, reportedIn: name };
    await writeFile(path.join(evidenceDir, caseFileName(record.caseId)), redact(JSON.stringify(filed, null, 2)) + "\n", "utf8");
  }
  await writeFile(file, redact(markdown), "utf8");
  for (const record of reported) {
    if (record.state !== "REPORTED") await deps.store.transition(record, "REPORTED", STEWARD, `reported in ${name}`, { reportedIn: name });
  }
  deps.log.write({ agent: STEWARD, step: "briefing", result: `${name}: ${numbers.verified} verified, ${numbers.leftForYou} for you, ${reported.length} reported` });
  return { file, markdown, numbers, reported: reported.map((c) => c.caseId) };
}

/** The Steward as an Omega agent process. */
export function defineSteward(harness: HarnessHandle, deps: StewardDeps) {
  return harness.defineAgentProcess<Briefing>({
    name: STEWARD,
    duty: "Write the Dawn Briefing from case files and the patrol log, and file each finished case.",
    scopes: ["cases:write", "reports:write"],
    main: async (ctx) => {
      const briefing = await writeBriefing(deps);
      ctx.memory.append({ text: `Wrote ${path.basename(briefing.file)}.`, data: { ...briefing.numbers, reported: briefing.reported } }, { kind: "observe", tags: ["briefing"] });
      return briefing;
    },
  });
}
