import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CaseStore, type Case, type NewCase } from "../src/cases.js";
import { CheckpointFile, DEFAULT_OPTIONS, openNight, runPatrol, type Clock, type Crew, type PatrolOptions } from "../src/patrol.js";
import { PatrolLog } from "../src/patrol-log.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dirs: string[] = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const MIN = 60_000;

/** Virtual time: sleeping moves the clock forward at once. */
function virtualClock(start = Date.parse("2026-12-20T22:00:00.000Z")) {
  let now = start;
  const clock: Clock = { now: () => now, sleep: async (ms) => void (now += ms) };
  return { clock, advance: (ms: number) => void (now += ms), at: () => now };
}

const fresh = (id: string): NewCase => ({ caseId: `acme:${id}`, source: "sonar-issue", projectKey: "acme", rule: `typescript:${id}`, severity: "HIGH", file: `src/${id}.ts`, message: "m" });

async function setup(options: Partial<PatrolOptions> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "gargoyle-pat-"));
  dirs.push(root);
  const { clock, advance, at } = virtualClock();
  const store = new CaseStore(path.join(root, "state"));
  const log = new PatrolLog(path.join(root, "runs"), [], new Date(at()), false);
  // The real log stamps real time; keep its heartbeat bookkeeping on the virtual clock instead.
  const write = log.write.bind(log);
  log.write = (event) => (write(event), void (log.lastWriteAt = at()));
  log.lastWriteAt = at();

  const opts: PatrolOptions = { ...DEFAULT_OPTIONS, hours: 2, ...options };
  const checkpoints = new CheckpointFile(path.join(root, "state", "patrol.json"));
  const calls: string[] = [];
  let findings: NewCase[] = [fresh("A"), fresh("B")];

  const move = async (caseId: string, state: Case["state"], agent: string, patch: Partial<Case> = {}) => {
    const record = (await store.get(caseId))!;
    await store.transition(record, state, agent, undefined, patch, new Date(at()));
  };
  const crew: Crew = {
    lookout: async () => {
      calls.push("lookout");
      const queued: string[] = [];
      for (const f of findings) if (await store.createIfNew(f, "lookout", new Date(at()))) queued.push(f.caseId);
      findings = [];
      return { queued };
    },
    detective: async () => {
      calls.push("detective");
      let triaged = 0;
      for (const c of await store.list()) if (c.state === "DISCOVERED") (await move(c.caseId, "TRIAGED", "detective"), triaged++);
      return { triaged };
    },
    vigilante: async (caseId) => {
      calls.push(`fix ${caseId}`);
      advance(5 * MIN);
      await move(caseId, "VERIFYING", "vigilante", { commitSha: "abc" });
      return { status: "committed" };
    },
    warden: async (caseId) => {
      calls.push(`verify ${caseId}`);
      advance(5 * MIN);
      await move(caseId, "PR_READY", "warden", { outcome: "fixed" });
      return { status: "ready" };
    },
    steward: async () => {
      calls.push("steward");
      return { file: "reports/dawn.md" };
    },
  };
  const { checkpoint, resumed } = await openNight(checkpoints, opts, clock);
  const events = async () => (await readFile(log.file, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  return {
    root, store, log, crew, calls, checkpoints, checkpoint, resumed, clock, advance, at, events, opts,
    addFindings: (more: NewCase[]) => void (findings = more),
    run: (signal?: AbortSignal) => runPatrol({ crew, districts: ["acme"], store, log, checkpoints, checkpoint, resumed, options: opts, clock, signal }),
  };
}

test("a night: scan, then one case at a time, heartbeats while idle, rescans every 30 minutes, briefing at dawn", async () => {
  const t = await setup();
  const file = await t.run();
  assert.equal(file, "reports/dawn.md");

  assert.deepEqual(t.calls.slice(0, 6), ["lookout", "detective", "fix acme:A", "verify acme:A", "fix acme:B", "verify acme:B"]);
  // 2 hours with a 30-minute scan interval: scans at 0, 30, 60, 90 minutes.
  assert.equal(t.calls.filter((c) => c === "lookout").length, 4);
  assert.equal(t.calls.at(-1), "steward");

  const events = await t.events();
  const beats = events.filter((e) => e.step === "heartbeat");
  assert.ok(beats.length >= 6, `expected heartbeats while idle, got ${beats.length}`);
  assert.deepEqual(beats[0].queue, { PR_READY: 2 });
  assert.equal((await t.checkpoints.load())?.finished, true);
});

test("new findings from a later scan are worked the same night", async () => {
  const t = await setup();
  const lookout = t.crew.lookout;
  let scans = 0;
  t.crew.lookout = async (district) => {
    if (++scans === 2) t.addFindings([fresh("C")]);
    return lookout(district);
  };
  await t.run();
  assert.ok(t.calls.includes("fix acme:C") && t.calls.includes("verify acme:C"));
  assert.ok(t.calls.indexOf("fix acme:C") > t.calls.indexOf("lookout", 3));
});

test("when no model has quota, fixes wait out the backoff instead of hammering the provider", async () => {
  const t = await setup({ quotaBackoffMs: 40 * MIN });
  const fix = t.crew.vigilante;
  const attempts: number[] = [];
  t.crew.vigilante = async (caseId) => {
    attempts.push(t.at());
    if (attempts.length === 1) return { status: "deferred", reason: "quota" };
    return fix(caseId);
  };
  await t.run();
  assert.ok(attempts.length >= 2);
  assert.ok(attempts[1]! - attempts[0]! >= 40 * MIN, `retried after ${(attempts[1]! - attempts[0]!) / MIN} minutes`);
  assert.match((await t.events()).find((e) => e.step === "wait").result, /no model has quota/);
  assert.ok(t.calls.includes("verify acme:B"), "both cases were still fixed that night");
});

test("a pending quality gate does not block the next case, and is revisited later", async () => {
  const t = await setup();
  const verify = t.crew.warden;
  let firstLook = true;
  t.crew.warden = async (caseId) => {
    if (caseId === "acme:A" && firstLook) {
      firstLook = false;
      t.calls.push("pending acme:A");
      return { status: "pending", reason: "slow" };
    }
    return verify(caseId);
  };
  await t.run();
  assert.deepEqual(t.calls.slice(2, 7), ["fix acme:A", "pending acme:A", "fix acme:B", "verify acme:B", "verify acme:A"]);
});

test("a step that throws is logged with a backoff, and the patrol carries on", async () => {
  const t = await setup();
  const detective = t.crew.detective;
  let first = true;
  t.crew.detective = async (district) => {
    if (first) {
      first = false;
      throw new Error("model provider exploded");
    }
    return detective(district);
  };
  await t.run();
  const error = (await t.events()).find((e) => e.result === "error");
  assert.equal(error.step, "triage");
  assert.equal(error.error, "model provider exploded");
  assert.ok(t.calls.includes("verify acme:B"), "the next scan triaged the cases and the night went on");
});

test("a restart before dawn resumes the same night at the checkpointed step; after dawn it starts a new one", async () => {
  const t = await setup();
  await t.checkpoints.save({ ...t.checkpoint, step: "fix", caseId: "acme:A" });
  t.advance(30 * MIN);
  const again = await openNight(t.checkpoints, t.opts, t.clock);
  assert.equal(again.resumed, true);
  assert.equal(again.checkpoint.night, t.checkpoint.night);
  assert.equal(again.checkpoint.restarts, 1);

  const second = await runPatrol({ crew: t.crew, districts: ["acme"], store: t.store, log: t.log, checkpoints: t.checkpoints, checkpoint: again.checkpoint, resumed: true, options: t.opts, clock: t.clock });
  assert.ok(second);
  const resumedLine = (await t.events()).find((e) => e.step === "resume");
  assert.match(resumedLine.result, /RESUMED patrol \(restart 1\) at step fix of case acme:A/);

  t.advance(3 * 3600_000);
  const nextNight = await openNight(t.checkpoints, t.opts, t.clock);
  assert.equal(nextNight.resumed, false);
  assert.notEqual(nextNight.checkpoint.night, t.checkpoint.night);
});

test("a stop request ends the patrol without a briefing, and leaves the night resumable", async () => {
  const t = await setup();
  const stop = new AbortController();
  const fix = t.crew.vigilante;
  t.crew.vigilante = async (caseId) => {
    stop.abort();
    return fix(caseId);
  };
  assert.equal(await t.run(stop.signal), undefined);
  assert.ok(!t.calls.includes("steward"));
  assert.notEqual((await t.checkpoints.load())?.finished, true);
  assert.match(JSON.stringify(await t.events()), /patrol stopped before dawn/);
});

test("districts: the second is scanned only when the first has nothing to fix, and the first is always fixed first", async () => {
  const t = await setup();
  const med = (id: string): NewCase => ({ ...fresh(id), caseId: `med:${id}`, projectKey: "med" });
  const scanned: string[] = [];
  const pending: Record<string, NewCase[]> = { acme: [fresh("A")], med: [med("M")] };
  t.crew.lookout = async (district) => {
    scanned.push(district);
    t.calls.push(`lookout ${district}`);
    const queued: string[] = [];
    for (const f of pending[district] ?? []) if (await t.store.createIfNew(f, "lookout")) queued.push(f.caseId);
    pending[district] = [];
    // A new BloodLine finding turns up on the second scan, while MedicineLink still has work.
    if (district === "acme" && scanned.filter((d) => d === "acme").length === 1) pending.acme = [];
    return { queued };
  };
  t.crew.detective = async (district) => {
    t.calls.push(`detective ${district}`);
    let triaged = 0;
    for (const c of await t.store.list()) if (c.state === "DISCOVERED" && c.projectKey === district) (await t.store.transition(c, "TRIAGED", "detective"), triaged++);
    return { triaged };
  };
  await runPatrol({ crew: t.crew, districts: ["acme", "med"], store: t.store, log: t.log, checkpoints: t.checkpoints, checkpoint: t.checkpoint, resumed: false, options: t.opts, clock: t.clock });

  // First scan: BloodLine has work, so MedicineLink waits.
  assert.deepEqual(t.calls.slice(0, 4), ["lookout acme", "detective acme", "fix acme:A", "verify acme:A"]);
  // Next scan: BloodLine is done, so the patrol moves on to MedicineLink.
  assert.deepEqual(t.calls.slice(4, 10), ["lookout acme", "detective acme", "lookout med", "detective med", "fix med:M", "verify med:M"]);
  assert.match(JSON.stringify(await t.events()), /acme has nothing to fix; moving on to the next district/);
});

test("with both districts holding work, BloodLine's cases go first whatever their age", async () => {
  const t = await setup();
  await t.store.createIfNew({ ...fresh("M"), caseId: "med:M", projectKey: "med" }, "lookout", new Date(t.at() - 3600_000));
  await t.store.transition((await t.store.get("med:M"))!, "TRIAGED", "detective");
  await runPatrol({ crew: t.crew, districts: ["acme", "med"], store: t.store, log: t.log, checkpoints: t.checkpoints, checkpoint: t.checkpoint, resumed: false, options: t.opts, clock: t.clock });
  const fixes = t.calls.filter((c) => c.startsWith("fix"));
  assert.deepEqual(fixes, ["fix acme:A", "fix acme:B", "fix med:M"]);
});

/** Run test/patrol-child.ts as its own Node process (not through the tsx CLI, so a kill reaches it directly). */
function child(root: string) {
  const proc = spawn(process.execPath, ["--import", "tsx", path.join(HERE, "patrol-child.ts"), root], {
    cwd: path.join(HERE, ".."),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let output = "";
  proc.stdout.on("data", (d) => (output += d));
  proc.stderr.on("data", (d) => (output += d));
  const exited = new Promise<number | null>((resolve) => proc.on("close", resolve));
  return { proc, exited, output: () => output };
}

test("pull the plug: kill the patrol mid-fix, restart it, and no finished step repeats", { timeout: 600_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "gargoyle-plug-"));
  dirs.push(root);
  const effects = path.join(root, "effects.log");

  // First run: wait until the fix of case B is under way, then kill the process outright.
  const first = child(root);
  const deadline = Date.now() + 240_000;
  let ready = false;
  while (!ready && Date.now() < deadline) {
    const done = existsSync(effects) ? await readFile(effects, "utf8") : "";
    ready = done.includes("verified acme:A") && existsSync(path.join(root, "fixing-acme_B"));
    if (!ready) await new Promise((r) => setTimeout(r, 100));
  }
  first.proc.kill("SIGKILL");
  await first.exited;
  assert.ok(ready, `the first patrol never reached case B's fix.\nchild output:\n${first.output().slice(-1500)}`);
  const before = await readFile(effects, "utf8");
  assert.match(before, /verified acme:A/);
  assert.doesNotMatch(before, /committed acme:B/, "killed before B's fix finished");

  // Second run: same night, resumed at B's fix; ends at dawn with a briefing.
  const second = child(root);
  const code = await Promise.race([second.exited, new Promise<"hung">((r) => setTimeout(() => r("hung"), 240_000))]);
  if (code === "hung") {
    second.proc.kill("SIGKILL");
    const runs = path.join(root, "runs");
    const logs = existsSync(runs) ? (await import("node:fs")).readdirSync(runs) : [];
    const tail = logs.length ? (await readFile(path.join(runs, logs[0]!), "utf8")).slice(-1500) : "(no log)";
    assert.fail(`restarted patrol hung.\nchild output:\n${second.output().slice(-1500)}\npatrol log:\n${tail}`);
  }
  assert.equal(code, 0, second.output());

  const lines = (await readFile(effects, "utf8")).trim().split("\n");
  assert.deepEqual(lines, ["committed acme:A", "verified acme:A", "committed acme:B", "verified acme:B", "briefing"]);
  const log = await readFile(path.join(root, "runs", (await import("node:fs")).readdirSync(path.join(root, "runs")).find((f) => f.startsWith("patrol-"))!), "utf8");
  assert.match(log, /RESUMED patrol \(restart 1\) at step fix of case acme:B/);
  assert.match(log, /RESUMED case acme:B at step FIXING/);
});
