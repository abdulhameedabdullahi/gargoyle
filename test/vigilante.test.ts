import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CaseStore, type Case } from "../src/cases.js";
import { branchFor, defineVigilante, fixCase, fixPrompt, nextCase, type VigilanteDeps } from "../src/crew/vigilante.js";
import { Git } from "../src/git.js";
import { startHarness } from "../src/omega.js";
import { PatrolLog } from "../src/patrol-log.js";

const FAKE_TIRION = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-tirion.mjs");
const dirs: string[] = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});
beforeEach(() => {
  process.env.FAKE_TIRION_MODE = "fix";
  process.env.FAKE_TIRION_NO_QUOTA = "";
});

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), "gargoyle-vig-"));
  dirs.push(root);
  const repo = path.join(root, "repo");
  await mkdir(path.join(repo, "src"), { recursive: true });
  const git = new Git(repo);
  await git.run(["init", "--quiet", "-b", "main"]);
  await git.run(["config", "user.name", "Test"]);
  await git.run(["config", "user.email", "test@example.invalid"]);
  await git.run(["config", "core.autocrlf", "false"]);
  await writeFile(path.join(repo, "src", "twilio.ts"), "const token = 'hunter2hunter2';\nexport default token;\n");
  await writeFile(path.join(repo, ".gitignore"), ".env\n");
  await writeFile(path.join(repo, ".env"), "LOCAL=1\n");
  await git.run(["add", "."]);
  await git.run(["commit", "--quiet", "-m", "initial"]);

  const calls = path.join(root, "calls.jsonl");
  process.env.FAKE_TIRION_CALLS = calls;
  const store = new CaseStore(path.join(root, "state"));
  await store.createIfNew(
    { caseId: "acme:AZx1", source: "sonar-issue", projectKey: "acme", rule: "typescript:S2068", severity: "HIGH", file: "src/twilio.ts", line: 1, message: "Hardcoded credential." },
    "lookout",
  );
  let record = (await store.get("acme:AZx1"))!;
  record = await store.transition(record, "TRIAGED", "detective", "safe", { classification: "safe", reason: "r" });

  const deps: VigilanteDeps = {
    repoPath: repo,
    git,
    baseBranch: "main",
    tirionLogDir: path.join(root, "runs", "tirion"),
    tirion: {
      command: process.execPath,
      prefixArgs: [FAKE_TIRION],
      timeoutSeconds: 60,
      routes: [{ model: "gemini-flash-latest", profile: "google" }, { model: "llama-3.3-70b-versatile", profile: "groq" }],
    },
    store,
    log: new PatrolLog(path.join(root, "runs"), [], new Date(), false),
  };
  const tirionCalls = async () =>
    existsSync(calls) ? (await readFile(calls, "utf8")).trim().split("\n").map((line) => JSON.parse(line)) : [];
  return { root, repo, git, store, deps, record, tirionCalls };
}

test("a safe case is fixed by Tirion on its own branch and committed by Gargoyle", async () => {
  const { repo, git, store, deps, record, tirionCalls } = await setup();
  const result = await fixCase(record, deps);
  assert.equal(result.status, "committed");

  const after = (await store.get(record.caseId))!;
  assert.equal(after.state, "VERIFYING");
  assert.equal(after.attempts, 1);
  assert.equal(after.branch, "gargoyle/AZx1");
  assert.equal(after.commitSha, await git.out(["rev-parse", "gargoyle/AZx1"]));
  assert.deepEqual(after.history.map((h) => h.state), ["DISCOVERED", "TRIAGED", "FIXING", "FIXING", "VERIFYING"]);

  assert.equal(await git.currentBranch(), "gargoyle/AZx1");
  assert.deepEqual(await git.changedFiles(), []);
  assert.match(await readFile(path.join(repo, "src", "twilio.ts"), "utf8"), /process\.env\.TWILIO_TOKEN/);
  const message = await git.out(["log", "-1", "--format=%B"]);
  assert.match(message, /Gargoyle-Case: acme:AZx1/);
  assert.match(message, /Gargoyle-Attempt: 1/);
  assert.ok(existsSync(path.join(repo, ".env")), "ignored files survive");

  const [call] = await tirionCalls();
  assert.equal(call.sessionId, "gargoyle-acme-AZx1-1");
  assert.equal(call.model, "gemini-flash-latest");
  assert.match(call.prompt, /Edit only: src\/twilio.ts, .env.example/);
  assert.ok(existsSync(path.join(deps.tirionLogDir, "acme%3AAZx1-1.log")));
});

test("a fix that touches other files is reverted and escalated", async () => {
  const { git, store, deps, record } = await setup();
  process.env.FAKE_TIRION_MODE = "wide";
  const result = await fixCase(record, deps);
  assert.equal(result.status, "escalated");
  const after = (await store.get(record.caseId))!;
  assert.equal(after.state, "ESCALATED");
  assert.equal(after.outcome, "escalated");
  assert.match(after.history.at(-1)!.note!, /src\/other.ts/);
  assert.deepEqual(await git.changedFiles(), []);
  assert.equal(await git.out(["rev-list", "--count", "main..gargoyle/AZx1"]), "0");
});

test("a Tirion failure or an empty change is escalated as failed", async () => {
  for (const mode of ["fail", "none"]) {
    const { store, deps, record } = await setup();
    process.env.FAKE_TIRION_MODE = mode;
    const result = await fixCase(record, deps);
    assert.equal(result.status, "failed", mode);
    assert.equal((await store.get(record.caseId))?.outcome, "failed", mode);
  }
});

test("after a crash between commit and checkpoint, the commit is reused and Tirion is not run again", async () => {
  const { store, deps, record, tirionCalls } = await setup();
  await fixCase(record, deps);
  // Simulate the crash: the commit exists, but the case file still says FIXING with no commit.
  const committed = (await store.get(record.caseId))!;
  await store.save({ ...committed, state: "FIXING", commitSha: undefined });

  const resumed = await nextCase(store);
  assert.equal(resumed?.caseId, record.caseId);
  const result = await fixCase(resumed!, deps);
  assert.deepEqual(result, { status: "committed", caseId: record.caseId, commitSha: committed.commitSha, reused: true });
  assert.equal((await tirionCalls()).length, 1);
  const log = await readFile(deps.log.file, "utf8");
  assert.match(log, /RESUMED case acme:AZx1 at step FIXING/);
});

test("half-written changes from an interrupted Tirion run are discarded before the rerun", async () => {
  const { repo, git, store, deps, record, tirionCalls } = await setup();
  await git.run(["checkout", "--quiet", "-b", branchFor(record)]);
  await writeFile(path.join(repo, "src", "twilio.ts"), "half written");
  await writeFile(path.join(repo, "src", "stray.ts"), "stray");
  const fixing = await store.transition(record, "FIXING", "vigilante", "attempt 1", { attempts: 1, branch: branchFor(record) });

  const result = await fixCase(fixing, deps);
  assert.equal(result.status, "committed");
  assert.equal((await tirionCalls()).length, 1);
  assert.ok(!existsSync(path.join(repo, "src", "stray.ts")));
});

test("uncommitted changes on another branch are never touched", async () => {
  const { repo, deps, record } = await setup();
  await writeFile(path.join(repo, "src", "twilio.ts"), "someone's work in progress");
  await assert.rejects(fixCase(record, deps), /uncommitted changes on main/);
  assert.equal(await readFile(path.join(repo, "src", "twilio.ts"), "utf8"), "someone's work in progress");
});

test("a case sent back by the Warden gets one more attempt with the failing conditions, then escalates", async () => {
  const { store, deps, record, tirionCalls } = await setup();
  await fixCase(record, deps);
  const gate = { status: "ERROR" as const, conditions: [{ status: "ERROR", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "0.0" }] };
  const sendBack = async () => {
    const current = (await store.get(record.caseId))!;
    return store.transition(current, "FIXING", "warden", "gate failed", { gate } as Partial<Case>);
  };

  const second = await fixCase(await sendBack(), deps);
  assert.equal(second.status, "committed");
  const calls = await tirionCalls();
  assert.equal(calls[1].sessionId, "gargoyle-acme-AZx1-2");
  assert.match(calls[1].prompt, /new_coverage = 0.0 \(must be LT 80\)/);

  const third = await fixCase(await sendBack(), deps);
  assert.equal(third.status, "failed");
  assert.equal((await store.get(record.caseId))?.state, "ESCALATED");
});

test("when a model is out of quota, the next route takes over", async () => {
  const { repo, store, deps, record, tirionCalls } = await setup();
  process.env.FAKE_TIRION_NO_QUOTA = "gemini-flash-latest";
  const result = await fixCase(record, deps);
  assert.equal(result.status, "committed");
  assert.deepEqual((await tirionCalls()).map((c) => c.model), ["gemini-flash-latest", "llama-3.3-70b-versatile"]);
  assert.match(await readFile(path.join(repo, "src", "twilio.ts"), "utf8"), /process\.env\.TWILIO_TOKEN/);
  assert.match(await readFile(deps.log.file, "utf8"), /model-switch.*gemini-flash-latest@google -> llama-3.3-70b-versatile@groq/);
  assert.equal((await store.get(record.caseId))?.state, "VERIFYING");
});

test("when every route is out of quota, the case waits without losing its attempt", async () => {
  const { git, store, deps, record } = await setup();
  process.env.FAKE_TIRION_NO_QUOTA = "gemini-flash-latest,llama-3.3-70b-versatile";
  const deferred = await fixCase(record, deps);
  assert.equal(deferred.status, "deferred");
  const waiting = (await store.get(record.caseId))!;
  assert.equal(waiting.state, "FIXING");
  assert.equal(waiting.attempts, 1);
  assert.equal(waiting.outcome, undefined);
  assert.deepEqual(await git.changedFiles(), []);

  // Quota is back: the same attempt goes through.
  process.env.FAKE_TIRION_NO_QUOTA = "";
  const result = await fixCase((await nextCase(store))!, deps);
  assert.equal(result.status, "committed");
  assert.equal((await store.get(record.caseId))?.attempts, 1);
});

test("npm fixes may only touch package.json and the lockfile", () => {
  const prompt = fixPrompt(
    { caseId: "acme:npm:axios", source: "npm-audit", rule: "npm-audit", message: "axios: SSRF", details: { package: "axios", fixVersion: "1.7.9" } } as Case,
    1,
  );
  assert.match(prompt, /Upgrade axios to 1.7.9/);
  assert.match(prompt, /Edit only: package.json, package-lock.json/);
});

test("the Vigilante runs as an Omega agent process", async () => {
  const { root, store, deps, record } = await setup();
  const harness = await startHarness("gargoyle-test", path.join(root, "omega"));
  try {
    const first = await defineVigilante(harness, deps).start();
    assert.equal(first.error, undefined);
    assert.equal(first.value?.status, "committed");
    const idle = await defineVigilante(harness, deps).start();
    assert.deepEqual(idle.value, { status: "idle" });
  } finally {
    await harness.stop();
  }
  assert.equal((await store.get(record.caseId))?.state, "VERIFYING");
});
