import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { CaseStore, type NewCase } from "../src/cases.js";
import { classifyByRules, defineDetective, parseModelVerdict, readSnippet, triageAll, type DetectiveDeps } from "../src/crew/detective.js";
import { createModelChain, type AskModel } from "../src/models.js";
import { startHarness } from "../src/omega.js";
import { PatrolLog } from "../src/patrol-log.js";

const dirs: string[] = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const base = { projectKey: "acme", severity: "HIGH", message: "m" } as const;

const CASES: NewCase[] = [
  { ...base, caseId: "acme:CRED", source: "sonar-issue", rule: "typescript:S2068", file: "src/twilio.ts", line: 3 },
  { ...base, caseId: "acme:SQLI", source: "sonar-issue", rule: "tssecurity:S3649", file: "src/twilio.ts", line: 3 },
  { ...base, caseId: "acme:ODD", source: "sonar-issue", rule: "typescript:S9999", file: "src/twilio.ts", line: 3 },
  { ...base, caseId: "acme:GONE", source: "sonar-issue", rule: "typescript:S2068", file: "src/deleted.ts", line: 1 },
  { ...base, caseId: "acme:HS1", source: "sonar-hotspot", rule: "hotspot:insecure-conf", file: "src/twilio.ts" },
  { ...base, caseId: "acme:npm:axios", source: "npm-audit", rule: "npm-audit", file: "package.json",
    details: { package: "axios", isDirect: true, fixAvailable: true, fixVersion: "1.7.9", fixIsSemVerMajor: false } },
  { ...base, caseId: "acme:npm:express", source: "npm-audit", rule: "npm-audit", file: "package.json",
    details: { package: "express", isDirect: true, fixAvailable: true, fixPackage: "express", fixVersion: "5.0.0", fixIsSemVerMajor: true } },
  { ...base, caseId: "acme:npm:left-pad", source: "npm-audit", rule: "npm-audit", file: "package.json",
    details: { package: "left-pad", isDirect: false, fixAvailable: false } },
];

async function setup(ask: AskModel) {
  const root = await mkdtemp(path.join(tmpdir(), "gargoyle-det-"));
  dirs.push(root);
  const repo = path.join(root, "repo");
  await mkdir(path.join(repo, "src"), { recursive: true });
  await writeFile(path.join(repo, "src", "twilio.ts"), "import twilio from 'twilio';\n\nconst token = 'hunter2hunter2';\nexport default token;\n");
  const store = new CaseStore(path.join(root, "state"));
  for (const fresh of CASES) await store.createIfNew(fresh, "lookout");
  const deps: DetectiveDeps = { targetRepoPath: repo, store, log: new PatrolLog(path.join(root, "runs"), [], new Date(), false), ask };
  return { root, repo, store, deps };
}

const noModel: AskModel = async () => {
  throw new (await import("../src/models.js")).NoModelError("none");
};

test("rules classify the known cases and leave unknown rules to the model", async () => {
  const { store, deps } = await setup(noModel);
  const summary = await triageAll(deps);
  assert.equal(summary.triaged, CASES.length);

  const expect: Record<string, [string, string]> = {
    "acme:CRED": ["safe", "TRIAGED"],
    "acme:SQLI": ["investigate", "TRIAGED"],
    "acme:ODD": ["human", "ESCALATED"], // unknown rule and no model: fail safe
    "acme:GONE": ["human", "ESCALATED"],
    "acme:HS1": ["human", "ESCALATED"],
    "acme:npm:axios": ["safe", "TRIAGED"],
    "acme:npm:express": ["human", "ESCALATED"],
    "acme:npm:left-pad": ["human", "ESCALATED"],
  };
  for (const [caseId, [classification, state]] of Object.entries(expect)) {
    const record = await store.get(caseId);
    assert.equal(record?.classification, classification, caseId);
    assert.equal(record?.state, state, caseId);
    assert.ok(record?.reason, caseId);
    assert.equal(record?.history.at(-1)?.agent, "detective");
  }
  assert.equal((await store.get("acme:npm:express"))?.outcome, "escalated");

  // A second pass has nothing left to do.
  assert.equal((await triageAll(deps)).triaged, 0);
});

test("the model decides unknown rules but can never mark a case safe", async () => {
  const questions: string[] = [];
  const { store, deps } = await setup(async (_instructions, question) => {
    questions.push(question);
    return { text: 'Sure: {"classification": "safe", "reason": "Small local change."}', model: "fake:lite", tokens: 42 };
  });
  const summary = await triageAll(deps);
  assert.equal(summary.byModel, 1);
  assert.equal(summary.tokens, 42);
  assert.equal(questions.length, 1);
  assert.match(questions[0]!, /S9999/);
  assert.match(questions[0]!, />\s+3 \| const token/); // the snippet marks the flagged line
  const odd = await store.get("acme:ODD");
  assert.equal(odd?.classification, "investigate");
  assert.equal(odd?.state, "TRIAGED");
});

test("an unreadable model answer escalates to a human", () => {
  assert.equal(parseModelVerdict("I think it is fine", "m"), undefined);
  assert.equal(parseModelVerdict('{"classification": "yolo", "reason": "x"}', "m"), undefined);
  assert.equal(parseModelVerdict('{"classification": "human", "reason": "Needs a product call."}', "m")?.classification, "human");
});

test("snippets never read outside the target clone", async () => {
  const { repo } = await setup(noModel);
  assert.equal(await readSnippet(repo, "../../etc/passwd", 1), undefined);
  assert.equal(await readSnippet(repo, path.resolve(repo, "..", "outside.txt"), 1), undefined);
  assert.ok(await readSnippet(repo, "src/twilio.ts", 3));
});

test("hotspots go to a human even when the rule is known", () => {
  const verdict = classifyByRules({ ...(CASES[4] as any), rule: "typescript:S2068" }, true);
  assert.equal(verdict?.classification, "human");
});

test("the model chain retries, switches on quota errors, and logs each switch", async () => {
  const calls: string[] = [];
  const switches: string[] = [];
  const ask = createModelChain({
    models: ["google:a", "groq:b"],
    baseDelayMs: 1,
    onSwitch: (from, to) => switches.push(`${from}->${to}`),
    run: async (model) => {
      calls.push(model);
      if (model === "google:a") throw new Error("Model provider google:a failed: 429 RESOURCE_EXHAUSTED");
      return { text: "ok", tokens: 1 };
    },
  });
  const reply = await ask("i", "q");
  assert.equal(reply.model, "groq:b");
  assert.deepEqual(calls, ["google:a", "google:a", "groq:b"]);
  assert.deepEqual(switches, ["google:a->groq:b"]);
});

test("a real Omega runAgent call goes through (echo model, no key needed)", async () => {
  const ask = createModelChain({ models: ["echo"] });
  const reply = await ask("Answer in JSON.", "hello gargoyle");
  assert.equal(reply.model, "echo");
  assert.match(reply.text, /hello gargoyle/);
});

test("the Detective runs as an Omega agent process", async () => {
  const { root, deps } = await setup(noModel);
  const harness = await startHarness("gargoyle-test", path.join(root, "omega"));
  try {
    const result = await defineDetective(harness, deps).start();
    assert.equal(result.error, undefined);
    assert.equal(result.record.status, "stopped");
    assert.equal(result.value?.triaged, CASES.length);
  } finally {
    await harness.stop();
  }
  const log = await readFile(deps.log.file, "utf8");
  assert.equal(log.trim().split("\n").length, CASES.length);
});
