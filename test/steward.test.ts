import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { CaseStore, type Case } from "../src/cases.js";
import { closingLine, defineSteward, openingLine, writeBriefing, type StewardDeps } from "../src/crew/steward.js";
import { startHarness } from "../src/omega.js";
import { PatrolLog } from "../src/patrol-log.js";

const dirs: string[] = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const NIGHT = "2026-12-20T22:00:00.000Z";
const DAWN = new Date("2026-12-21T05:00:00.000Z");
const SECRET = "ghp_supersecrettoken123";

function makeCase(id: string, patch: Partial<Case>): Case {
  const at = "2026-12-20T23:00:00.000Z";
  return {
    caseId: `acme:${id}`, source: "sonar-issue", projectKey: "acme", rule: `typescript:${id}`, severity: "HIGH",
    file: `src/${id}.ts`, line: 3, message: "m", state: "DISCOVERED", attempts: 0, discoveredAt: at, updatedAt: at,
    history: [{ at, agent: "lookout", state: "DISCOVERED" }, { at, agent: "detective", state: "TRIAGED", note: "safe" }],
    ...patch,
  };
}

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), "gargoyle-stw-"));
  dirs.push(root);
  const store = new CaseStore(path.join(root, "state"));
  const ok = { status: "OK" as const, conditions: [] };
  const cases = [
    makeCase("S2068", { state: "PR_READY", outcome: "fixed", classification: "safe", gate: ok, prNumber: 14, prUrl: "https://github.example/pr/14", prState: "ready" }),
    makeCase("S3649", { state: "PR_READY", outcome: "fixed", classification: "investigate", gate: ok, prNumber: 15, prUrl: "https://github.example/pr/15", prState: "draft" }),
    makeCase("HS1", { source: "sonar-hotspot", state: "ESCALATED", outcome: "escalated", classification: "human",
      history: [{ at: NIGHT, agent: "detective", state: "ESCALATED", note: "Security hotspots need a human to judge whether the code is actually at risk." }] }),
    makeCase("S4423", { state: "ESCALATED", outcome: "failed", prNumber: 16, prUrl: "https://github.example/pr/16", prState: "closed",
      failure: `token ${SECRET} leaked in test output`,
      history: [
        { at: NIGHT, agent: "detective", state: "TRIAGED", note: "safe" },
        { at: NIGHT, agent: "warden", state: "ESCALATED", note: "The SonarQube quality gate failed after 2 attempts." },
      ] }),
    // PR_READY without a passing gate must never be called fixed.
    makeCase("S5332", { state: "PR_READY", outcome: "fixed", classification: "safe", gate: { status: "ERROR", conditions: [] }, prNumber: 17, prUrl: "https://github.example/pr/17" }),
    makeCase("S5547", { state: "FIXING", attempts: 1 }),
    makeCase("OLD", { state: "REPORTED", reportedIn: "dawn-2026-12-19.md", outcome: "fixed", gate: ok,
      history: [{ at: "2026-12-19T01:00:00.000Z", agent: "detective", state: "TRIAGED" }] }),
  ];
  for (const record of cases) await store.save(record);

  const runs = path.join(root, "runs");
  await mkdir(runs, { recursive: true });
  const patrol = path.join(runs, "patrol-2026-12-20.log");
  const event = (ts: string, e: Record<string, unknown>) => JSON.stringify({ ts, ...e });
  await writeFile(patrol, [
    event(NIGHT, { agent: "lookout", step: "start", result: "patrolling acme" }),
    event("2026-12-21T01:00:00.000Z", { agent: "vigilante", step: "resume", caseId: "acme:S5547", result: "RESUMED case acme:S5547 at step FIXING, attempt 1" }),
    event("2026-12-21T02:00:00.000Z", { agent: "vigilante", step: "model-switch", result: "gemini -> groq" }),
    event("2026-12-21T03:00:00.000Z", { agent: "warden", step: "send-back", caseId: "acme:S4423", result: "gate failed" }),
    '{"ts": "2026-12-21T03:30:00.000Z", "agent": "war', // a line cut short by a crash
    event("2026-12-21T04:12:00.000Z", { agent: "lookout", step: "heartbeat", result: "idle" }),
  ].join("\n") + "\n");

  const deps: StewardDeps = {
    store,
    log: new PatrolLog(runs, [], DAWN, false),
    patrolLogs: [patrol],
    reportsDir: path.join(root, "reports"),
    district: "BloodLine",
    secrets: [SECRET],
    now: DAWN,
  };
  return { root, store, deps };
}

test("the Dawn Briefing counts the night from case files and the patrol log", async () => {
  const { store, deps } = await setup();
  const briefing = await writeBriefing(deps);
  const md = briefing.markdown;

  assert.equal(path.basename(briefing.file), "dawn-2026-12-21.md");
  assert.deepEqual(briefing.numbers, { runtimeMs: 6.2 * 3600_000, reviewed: 6, verified: 2, leftForYou: 3, crashesSurvived: 1, stillOnPatrol: 1 });
  assert.match(md, /\| On patrol \| 6h 12m \|/);
  assert.match(md, /A long night in the BloodLine district/);
  assert.match(md, /Three cases await you\./);

  // Sections in the PRD's order.
  const order = ["## The night in numbers", "## Threats neutralised", "## On your desk", "## What went wrong"].map((h) => md.indexOf(h));
  assert.deepEqual([...order].sort((a, b) => a - b), order);

  // Every fix line links its PR and case file; only gate-passed fixes are listed.
  assert.match(md, /`typescript:S2068` in `src\/S2068.ts`:3: \[PR #14\]\(https:\/\/github.example\/pr\/14\), quality gate passed\. \(\[case\]\(cases\/acme%253AS2068\.json\)\)/);
  assert.match(md, /PR #15.*Draft, needs your review/);
  assert.doesNotMatch(md, /PR #17/);
  assert.match(md, /Security hotspots need a human/);
  assert.match(md, /PR #16\]\(https:\/\/github.example\/pr\/16\) \(closed\)/);
  assert.match(md, /One fix failed and went to your desk/);
  assert.match(md, /1 switch to a backup model/);
  assert.match(md, /resumed one time/);
  assert.match(md, /One case is still in progress/);

  // Reported cases are filed, with evidence copies; secrets never reach the reports.
  assert.equal((await store.get("acme:S2068"))?.state, "REPORTED");
  assert.equal((await store.get("acme:S2068"))?.reportedIn, "dawn-2026-12-21.md");
  assert.equal((await store.get("acme:S5547"))?.state, "FIXING");
  assert.equal((await store.get("acme:OLD"))?.reportedIn, "dawn-2026-12-19.md", "earlier briefings keep their cases");
  assert.equal(briefing.reported.length, 5);
  const evidence = await readFile(path.join(deps.reportsDir, "cases", "acme%3AS4423.json"), "utf8");
  assert.doesNotMatch(evidence, new RegExp(SECRET));
  assert.match(evidence, /\[redacted\]/);
  assert.ok(md.split("\n").length < 45, "fits on one screen");
});

test("writing the briefing again the same morning gives the same report", async () => {
  const { deps } = await setup();
  const first = await writeBriefing(deps);
  const again = await writeBriefing(deps);
  assert.deepEqual(again.reported.sort(), first.reported.sort());
  assert.equal(again.markdown, first.markdown);
});

test("a quiet night says so", () => {
  const quiet = { runtimeMs: 0, reviewed: 0, verified: 0, leftForYou: 0, crashesSurvived: 0, stillOnPatrol: 0 };
  assert.equal(openingLine("BloodLine", quiet, 0), "Good morning. A quiet night in the BloodLine district: not a single threat stirred.");
  assert.equal(closingLine(quiet), "The gargoyle returns to its perch. Nothing awaits you.");
  assert.equal(openingLine("BloodLine", { ...quiet, reviewed: 3, verified: 3 }, 0), "Good morning. The BloodLine district slept soundly; three threats did not.");
});

test("the Steward runs as an Omega agent process", async () => {
  const { root, deps } = await setup();
  const harness = await startHarness("gargoyle-test", path.join(root, "omega"));
  try {
    const result = await defineSteward(harness, deps).start();
    assert.equal(result.error, undefined);
    assert.ok(existsSync(result.value!.file));
  } finally {
    await harness.stop();
  }
});
