import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { CaseStore, type Case, type Classification } from "../src/cases.js";
import { closeEscalatedPrs, defineWarden, nextVerifying, verifyCase, type WardenDeps } from "../src/crew/warden.js";
import { Git } from "../src/git.js";
import type { PullRequest, PullRequests } from "../src/github.js";
import { remoteIsRepo } from "../src/github.js";
import { runNpm, type NpmRun } from "../src/npm.js";
import { startHarness } from "../src/omega.js";
import { PatrolLog } from "../src/patrol-log.js";
import type { GateStatus, PullRequestAnalysis } from "../src/sonar.js";

const dirs: string[] = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

class FakeGitHub implements PullRequests {
  prs = new Map<number, PullRequest & { state: "open" | "closed"; head: string }>();
  calls: string[] = [];
  comments: { pr: number; body: string }[] = [];
  private next = 1;

  async findOpen(branch: string) {
    this.calls.push(`findOpen ${branch}`);
    return [...this.prs.values()].find((pr) => pr.head === branch && pr.state === "open");
  }
  async createDraft(input: { title: string; head: string; base: string; body: string }) {
    this.calls.push(`createDraft ${input.head}`);
    const pr = { number: this.next++, url: `https://github.example/pr/${this.next - 1}`, nodeId: `PR_${this.next - 1}`, draft: true, state: "open" as const, head: input.head };
    this.prs.set(pr.number, pr);
    return pr;
  }
  async markReady(pr: { number: number }) {
    this.calls.push(`markReady ${pr.number}`);
    this.prs.get(pr.number)!.draft = false;
  }
  async close(prNumber: number) {
    this.calls.push(`close ${prNumber}`);
    this.prs.get(prNumber)!.state = "closed";
  }
  async comment(prNumber: number, body: string) {
    this.comments.push({ pr: prNumber, body });
  }
}

/** SonarQube that analyses each PR after `delay` polls, at whatever commit the branch had when pushed. */
class FakeSonar {
  analysed = new Map<number, string>();
  gate: GateStatus = { status: "OK", conditions: [] };
  never = false;
  async pullRequestAnalysis(pr: number): Promise<PullRequestAnalysis | undefined> {
    if (this.never) return undefined;
    const sha = this.analysed.get(pr);
    return sha ? { analysisDate: new Date().toISOString(), commitSha: sha, gateStatus: this.gate.status } : undefined;
  }
  async qualityGate(): Promise<GateStatus> {
    return this.gate;
  }
}

async function setup(classification: Classification = "safe") {
  const root = await mkdtemp(path.join(tmpdir(), "gargoyle-war-"));
  dirs.push(root);
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  await mkdir(path.join(repo, "src"), { recursive: true });
  await new Git(root).run(["init", "--quiet", "--bare", "-b", "main", origin]);
  const git = new Git(repo);
  await git.run(["init", "--quiet", "-b", "main"]);
  for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.invalid"], ["core.autocrlf", "false"]]) {
    await git.run(["config", key!, value!]);
  }
  await writeFile(path.join(repo, "src", "twilio.ts"), "const token = 'hunter2hunter2';\n");
  await git.run(["add", "."]);
  await git.run(["commit", "--quiet", "-m", "initial"]);
  await git.run(["remote", "add", "origin", origin]);
  await git.run(["push", "--quiet", "origin", "main"]);

  const branch = "gargoyle/AZx1";
  const fix = async (content: string, attempt: number) => {
    await writeFile(path.join(repo, "src", "twilio.ts"), content);
    await git.run(["commit", "--quiet", "-am", `fix\n\nGargoyle-Case: acme:AZx1\nGargoyle-Attempt: ${attempt}`]);
    return git.out(["rev-parse", "HEAD"]);
  };
  await git.run(["checkout", "--quiet", "-b", branch]);
  const sha = await fix("const token = process.env.TWILIO_TOKEN;\n", 1);

  const store = new CaseStore(path.join(root, "state"));
  const at = new Date().toISOString();
  const record: Case = {
    caseId: "acme:AZx1", source: "sonar-issue", projectKey: "acme", rule: "typescript:S2068", severity: "HIGH",
    file: "src/twilio.ts", line: 1, message: "Hardcoded credential.", classification, reason: "r",
    state: "VERIFYING", attempts: 1, branch, commitSha: sha, discoveredAt: at, updatedAt: at,
    history: [{ at, agent: "vigilante", state: "VERIFYING", note: "committed" }],
  };
  await store.save(record);

  const github = new FakeGitHub();
  const sonar = new FakeSonar();
  const npmCalls: string[][] = [];
  let npmResult: NpmRun = { code: 0, tail: "ok", timedOut: false };
  const deps: WardenDeps = {
    repoPath: repo,
    git,
    baseBranch: "main",
    remoteAllowed: () => true,
    github,
    // Simulate SonarQube's PR analysis: it analyses whatever the remote branch holds.
    sonar: {
      pullRequestAnalysis: async (pr) => {
        const remoteSha = await git.remoteBranchSha(branch);
        if (remoteSha && !sonar.never) sonar.analysed.set(pr, remoteSha);
        return sonar.pullRequestAnalysis(pr);
      },
      qualityGate: () => sonar.qualityGate(),
    },
    checks: [["run", "build", "--if-present"]],
    npm: async (args) => {
      npmCalls.push(args);
      return npmResult;
    },
    store,
    log: new PatrolLog(path.join(root, "runs"), [], new Date(), false),
    gateTimeoutMs: 300,
    pollMs: 50,
  };
  return { root, repo, origin, git, store, deps, github, sonar, npmCalls, fix, record, setNpm: (r: NpmRun) => (npmResult = r) };
}

test("a passing fix is pushed, opened as a draft, and marked ready once the gate passes", async () => {
  const { git, store, deps, github, record } = await setup();
  const result = await verifyCase(record, deps);
  assert.equal(result.status, "ready");

  const after = (await store.get(record.caseId))!;
  assert.equal(after.state, "PR_READY");
  assert.equal(after.outcome, "fixed");
  assert.equal(after.prState, "ready");
  assert.equal(after.prNumber, 1);
  assert.equal(after.gate?.status, "OK");
  assert.equal(after.checkedSha, record.commitSha);
  assert.equal(await git.remoteBranchSha("gargoyle/AZx1"), record.commitSha);
  assert.deepEqual(github.calls, ["findOpen gargoyle/AZx1", "createDraft gargoyle/AZx1", "markReady 1"]);
  assert.match(github.comments.at(-1)!.body, /quality gate passed/);
});

test("a case that needs investigation keeps its draft even when the gate passes", async () => {
  const { store, deps, github, record } = await setup("investigate");
  const result = await verifyCase(record, deps);
  assert.equal(result.status, "review");
  assert.ok(!github.calls.some((call) => call.startsWith("markReady")));
  const after = (await store.get(record.caseId))!;
  assert.equal(after.state, "PR_READY");
  assert.equal(after.prState, "draft");
});

test("a failing gate goes back to the Vigilante once, then the draft is closed and the case escalated", async () => {
  const { store, deps, github, sonar, fix, record } = await setup();
  sonar.gate = { status: "ERROR", conditions: [{ status: "ERROR", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "0.0" }] };

  const first = await verifyCase(record, deps);
  assert.equal(first.status, "sent-back");
  let current = (await store.get(record.caseId))!;
  assert.equal(current.state, "FIXING");
  assert.equal(current.commitSha, record.commitSha, "the Vigilante sees it as returned");
  assert.match(current.failure!, /new_coverage = 0.0 \(must be LT 80\)/);

  // The Vigilante's second attempt lands on the same branch.
  const second = await fix("const token = process.env.TWILIO_TOKEN ?? '';\n", 2);
  current = await store.transition(current, "VERIFYING", "vigilante", "committed", { attempts: 2, commitSha: second });

  const final = await verifyCase(current, deps);
  assert.equal(final.status, "escalated");
  const after = (await store.get(record.caseId))!;
  assert.equal(after.state, "ESCALATED");
  assert.equal(after.outcome, "failed");
  assert.equal(after.prState, "closed");
  assert.equal(github.calls.filter((c) => c.startsWith("createDraft")).length, 1, "the PR is reused");
  assert.ok(github.calls.includes("close 1"));
});

test("failing build or tests send the case back before anything is pushed", async () => {
  const { git, store, deps, github, record, setNpm } = await setup();
  setNpm({ code: 1, tail: "TypeError: x is undefined", timedOut: false });
  const result = await verifyCase(record, deps);
  assert.equal(result.status, "sent-back");
  assert.equal(await git.remoteBranchSha("gargoyle/AZx1"), undefined);
  assert.deepEqual(github.calls, []);
  assert.match((await store.get(record.caseId))!.failure!, /npm run build --if-present.*\n.*TypeError/s);
});

test("a slow analysis leaves the case pending; the next visit skips finished steps", async () => {
  const { store, deps, github, sonar, npmCalls, record } = await setup();
  sonar.never = true;
  const pending = await verifyCase(record, deps);
  assert.equal(pending.status, "pending");
  let current = (await store.get(record.caseId))!;
  assert.equal(current.state, "VERIFYING");
  assert.equal(npmCalls.length, 1);

  sonar.never = false;
  current = (await nextVerifying(store))!;
  const done = await verifyCase(current, deps);
  assert.equal(done.status, "ready");
  assert.equal(npmCalls.length, 1, "checks are not rerun for the same commit");
  assert.equal(github.calls.filter((c) => c.startsWith("createDraft")).length, 1, "no second PR");
  assert.match(await import("node:fs/promises").then((fs) => fs.readFile(deps.log.file, "utf8")), /RESUMED case acme:AZx1 at step VERIFYING/);
});

test("an analysis of an older commit does not count", async () => {
  const { deps, sonar, record } = await setup();
  deps.sonar.pullRequestAnalysis = async () => ({ analysisDate: new Date().toISOString(), commitSha: "0000000", gateStatus: "OK" });
  sonar.gate = { status: "OK", conditions: [] };
  assert.equal((await verifyCase(record, deps)).status, "pending");
});

test("the Warden refuses to push anywhere but the target repo", async () => {
  const { deps, record } = await setup();
  deps.remoteAllowed = (url) => remoteIsRepo(url, "someone/bloodline-district");
  await assert.rejects(verifyCase(record, deps), /Refusing to push/);
  assert.ok(remoteIsRepo("https://github.com/Someone/bloodline-district.git", "someone/bloodline-district"));
  assert.ok(remoteIsRepo("git@github.com:someone/bloodline-district.git", "someone/bloodline-district"));
  assert.ok(!remoteIsRepo("https://github.com/someone/bloodline.git", "someone/bloodline-district"));
});

test("drafts left open by escalated cases are closed", async () => {
  const { store, deps, github, record } = await setup();
  const pr = await github.createDraft({ title: "t", head: "gargoyle/AZx1", base: "main", body: "b" });
  await store.save({ ...record, state: "ESCALATED", prNumber: pr.number, prState: "draft" });
  assert.equal(await closeEscalatedPrs(deps), 1);
  assert.equal((await store.get(record.caseId))?.prState, "closed");
  assert.equal(await closeEscalatedPrs(deps), 0);
});

test("real npm: build runs, and npm's placeholder test script is skipped", async () => {
  const { repo, git, store, deps, record } = await setup();
  await writeFile(
    path.join(repo, "package.json"),
    JSON.stringify({ name: "t", version: "1.0.0", scripts: { build: "node -e \"process.exit(0)\"", test: "echo \"Error: no test specified\" && exit 1" } }),
  );
  await git.run(["add", "package.json"]);
  await git.run(["commit", "--quiet", "-m", "pkg"]);
  const sha = await git.out(["rev-parse", "HEAD"]);
  await store.save({ ...record, commitSha: sha });
  deps.npm = (args, cwd) => runNpm(args, cwd);
  deps.checks = [["run", "build", "--if-present"], ["run", "test", "--if-present"]];
  const result = await verifyCase((await store.get(record.caseId))!, deps);
  assert.equal(result.status, "ready");
  const log = await import("node:fs/promises").then((fs) => fs.readFile(deps.log.file, "utf8"));
  assert.match(log, /npm run build --if-present: passed/);
  assert.match(log, /skipped npm test/);
});

test("the Warden runs as an Omega agent process", async () => {
  const { root, store, deps, record } = await setup();
  const harness = await startHarness("gargoyle-test", path.join(root, "omega"));
  try {
    const result = await defineWarden(harness, deps).start();
    assert.equal(result.error, undefined);
    assert.equal(result.value?.status, "ready");
    assert.deepEqual((await defineWarden(harness, deps).start()).value, { status: "idle" });
  } finally {
    await harness.stop();
  }
  assert.equal((await store.get(record.caseId))?.state, "PR_READY");
});
