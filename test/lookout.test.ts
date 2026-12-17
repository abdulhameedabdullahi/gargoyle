import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { CaseStore } from "../src/cases.js";
import { defineLookout, lookoutScan, type LookoutDeps } from "../src/crew/lookout.js";
import { parseNpmAudit } from "../src/npm-audit.js";
import { startHarness } from "../src/omega.js";
import { PatrolLog } from "../src/patrol-log.js";

const dirs: string[] = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function tempDir() {
  const dir = await mkdtemp(path.join(tmpdir(), "gargoyle-test-"));
  dirs.push(dir);
  return dir;
}

const AUDIT_JSON = JSON.stringify({
  auditReportVersion: 2,
  vulnerabilities: {
    axios: {
      name: "axios",
      severity: "high",
      isDirect: true,
      via: [{ title: "Axios SSRF", url: "https://github.com/advisories/GHSA-x", severity: "high", range: "<1.7.4" }],
      range: "1.0.0 - 1.7.3",
      fixAvailable: { name: "axios", version: "1.7.9", isSemVerMajor: false },
    },
    "@scope/wrapper": {
      name: "@scope/wrapper",
      severity: "moderate",
      isDirect: false,
      via: ["axios"],
      range: "*",
      fixAvailable: true,
    },
  },
});

async function setup(overrides: Partial<LookoutDeps> = {}) {
  const root = await tempDir();
  const deps: LookoutDeps = {
    projectKey: "acme_bloodline",
    targetRepoPath: root,
    sonar: {
      securityIssues: async () => ({
        filter: "impactSoftwareQualities=SECURITY",
        issues: [
          {
            key: "AZx1",
            rule: "typescript:S2068",
            component: "acme_bloodline:src/twilio.ts",
            line: 42,
            message: "Review this potentially hardcoded credential.",
            impacts: [{ softwareQuality: "SECURITY", severity: "HIGH" }],
          },
        ],
      }),
      hotspotsToReview: async () => [
        {
          key: "HS1",
          component: "acme_bloodline:src/app.ts",
          line: 7,
          message: "Make sure CORS is safe here.",
          vulnerabilityProbability: "MEDIUM",
          securityCategory: "insecure-conf",
        },
      ],
    },
    audit: async () => parseNpmAudit(AUDIT_JSON),
    store: new CaseStore(path.join(root, "state")),
    log: new PatrolLog(path.join(root, "runs"), [], new Date(), false),
    ...overrides,
  };
  return { root, deps };
}

test("parseNpmAudit reads advisories and fix information", () => {
  const [wrapper, axios] = parseNpmAudit(AUDIT_JSON);
  assert.equal(axios!.package, "axios");
  assert.equal(axios!.advisories[0]!.title, "Axios SSRF");
  assert.equal(axios!.fixVersion, "1.7.9");
  assert.equal(axios!.fixIsSemVerMajor, false);
  assert.deepEqual(wrapper!.viaPackages, ["axios"]);
  assert.equal(wrapper!.fixAvailable, true);
});

test("parseNpmAudit surfaces npm errors such as a missing lockfile", () => {
  assert.throws(() => parseNpmAudit(JSON.stringify({ error: { code: "ENOLOCK", summary: "no lockfile" } })), /ENOLOCK/);
});

test("the Lookout queues every finding once, and nothing new on the next scan", async () => {
  const { root, deps } = await setup();

  const first = await lookoutScan(deps);
  assert.deepEqual(
    [first.issues.queued, first.hotspots.queued, first.npm.queued],
    [1, 1, 2],
  );

  const second = await lookoutScan(deps);
  assert.equal(second.queued.length, 0);
  assert.equal(second.issues.found, 1);

  const cases = await deps.store.list();
  assert.equal(cases.length, 4);
  const credential = await deps.store.get("acme_bloodline:AZx1");
  assert.equal(credential?.state, "DISCOVERED");
  assert.equal(credential?.file, "src/twilio.ts");
  assert.equal(credential?.severity, "HIGH");
  assert.equal(credential?.history.length, 1);

  // Case ids hold ':' '/' and '@', none of which may appear in the file names.
  for (const name of await readdir(path.join(root, "state", "cases"))) assert.doesNotMatch(name, /[:/\\@]/);

  const log = (await readFile(deps.log.file, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(log.filter((event) => event.step === "queue").length, 4);
});

test("a failing source is logged and the others still run", async () => {
  const { deps } = await setup({
    audit: async () => {
      throw new Error("npm exploded");
    },
  });
  const summary = await lookoutScan(deps);
  assert.equal(summary.npm.error, "npm exploded");
  assert.equal(summary.issues.queued, 1);
  assert.equal(summary.hotspots.queued, 1);
});

test("the Lookout runs as an Omega agent process", async () => {
  const { root, deps } = await setup();
  const harness = await startHarness("gargoyle-test", path.join(root, "omega"));
  try {
    const result = await defineLookout(harness, deps).start();
    assert.equal(result.error, undefined);
    assert.equal(result.record.status, "stopped");
    assert.equal(result.value?.queued.length, 4);
  } finally {
    await harness.stop();
  }
});
