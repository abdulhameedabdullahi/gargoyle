// A short patrol in its own process, for the pull-the-plug test. It runs on a real Omega harness and a
// real checkpoint, case store and patrol log; only the crew is a stand-in that takes a little real time.
// Each finished side effect is appended to effects.log, so the test can see whether any repeated.
import { appendFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CaseStore } from "../src/cases.js";
import { startHarness } from "../src/omega.js";
import { CheckpointFile, DEFAULT_OPTIONS, openNight, realClock, runPatrol, type Clock, type Crew } from "../src/patrol.js";
import { PatrolLog } from "../src/patrol-log.js";

const root = process.argv[2]!;
const effects = path.join(root, "effects.log");
const effect = (line: string) => appendFileSync(effects, line + "\n");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A long night that ends as soon as both cases are verified: the clock jumps to dawn then. No step
// depends on how fast this machine starts Omega, so the test is the same under load.
const options = { ...DEFAULT_OPTIONS, hours: 1, scanIntervalMs: 60 * 60_000, heartbeatMs: 2_000 };
let allVerified = false;
const clock: Clock = { now: () => Date.now() + (allVerified ? 2 * 3600_000 : 0), sleep: (ms, signal) => realClock.sleep(Math.min(ms, 500), signal) };
const checkpoints = new CheckpointFile(path.join(root, "state", "patrol.json"));
const { checkpoint, resumed } = await openNight(checkpoints, options, realClock);
const log = new PatrolLog(path.join(root, "runs"), [], new Date(checkpoint.night), false);
const store = new CaseStore(path.join(root, "state"));
const harness = await startHarness("gargoyle-plug", path.join(root, "state", "omega"));

const step = async (caseId: string, state: "VERIFYING" | "PR_READY", agent: string) => {
  const record = (await store.get(caseId))!;
  await store.transition(record, state, agent);
};

const crew: Crew = {
  lookout: async () => {
    const queued: string[] = [];
    for (const id of ["A", "B"]) {
      const caseId = `acme:${id}`;
      if (await store.createIfNew({ caseId, source: "sonar-issue", projectKey: "acme", rule: "r", severity: "HIGH", message: "m" }, "lookout")) queued.push(caseId);
    }
    return { queued };
  },
  detective: async () => {
    for (const c of await store.list()) if (c.state === "DISCOVERED") await store.transition(c, "TRIAGED", "detective");
    return { triaged: 2 };
  },
  vigilante: async (caseId) => {
    const record = (await store.get(caseId))!;
    if (record.state === "FIXING") log.write({ agent: "vigilante", step: "resume", caseId, result: `RESUMED case ${caseId} at step FIXING` });
    else await store.transition(record, "FIXING", "vigilante");
    writeFileSync(path.join(root, `fixing-${caseId.replace(":", "_")}`), "");
    await sleep(1_500); // Tirion at work: the kill lands here for case B
    effect(`committed ${caseId}`);
    await step(caseId, "VERIFYING", "vigilante");
    return { status: "committed" };
  },
  warden: async (caseId) => {
    await sleep(200);
    effect(`verified ${caseId}`);
    await step(caseId, "PR_READY", "warden");
    allVerified = (await store.list()).every((c) => c.state === "PR_READY");
    return { status: "ready" };
  },
  steward: async () => {
    effect("briefing");
    return { file: "reports/dawn.md" };
  },
};

try {
  const night = harness.defineAgentProcess({
    name: "night-watch",
    main: (ctx) =>
      runPatrol({
        crew, districts: ["acme"], store, log, checkpoints, checkpoint, resumed, options, clock,
        onCheckpoint: (cp) => ctx.memory.append({ text: `checkpoint ${cp.step ?? "-"}`, data: { ...cp } }, { kind: "observe", tags: ["checkpoint"] }),
      }),
  });
  const result = await night.start();
  if (result.error) throw result.error;
} finally {
  await harness.stop();
}
