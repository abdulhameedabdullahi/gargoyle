// Verify the next fixed case on Omega: `npm run warden`.
import path from "node:path";
import { CaseStore } from "./cases.js";
import { ConfigError, loadGitHubConfig, loadPatrolConfig, secretValues } from "./config.js";
import { defineWarden, parseChecks, WARDEN } from "./crew/warden.js";
import { Git } from "./git.js";
import { gitAuthEnv, GitHubClient, remoteIsRepo } from "./github.js";
import { runNpm } from "./npm.js";
import { startHarness } from "./omega.js";
import { PatrolLog } from "./patrol-log.js";
import { SonarClient } from "./sonar.js";

async function main() {
  const config = loadPatrolConfig();
  const github = loadGitHubConfig();
  const log = new PatrolLog(config.runsDir, secretValues());
  const gateMinutes = Number(process.env.GATE_TIMEOUT_MINUTES);
  const harness = await startHarness("gargoyle", path.join(config.stateDir, "omega"));

  try {
    const warden = defineWarden(harness, {
      repoPath: config.targetRepoPath,
      git: new Git(config.targetRepoPath),
      baseBranch: config.baseBranch,
      remoteAllowed: (url) => remoteIsRepo(url, github.repo),
      pushEnv: gitAuthEnv(github.token),
      github: new GitHubClient(github.token, github.repo),
      sonar: new SonarClient(config.sonar),
      checks: parseChecks(process.env.TARGET_CHECKS),
      npm: (args, cwd, signal) => runNpm(args, cwd, { signal }),
      store: new CaseStore(config.stateDir),
      log,
      gateTimeoutMs: (Number.isFinite(gateMinutes) && gateMinutes > 0 ? gateMinutes : 20) * 60_000,
    });

    log.write({ agent: WARDEN, step: "start", result: `guarding ${github.repo}` });
    const result = await warden.start();
    if (result.error || !result.value) {
      log.write({ agent: WARDEN, step: "end", result: `process ${result.record.status}`, error: result.error?.message });
      process.exitCode = 1;
      return;
    }
    const value = result.value;
    log.write({
      agent: WARDEN,
      step: "end",
      result: value.status === "idle" ? "no case to verify" : "prUrl" in value ? `${value.status}: ${value.prUrl}` : `${value.status}: ${value.reason}`,
      ...(value.status !== "idle" ? { caseId: value.caseId } : {}),
    });
  } finally {
    await harness.stop();
  }
}

main().catch((error) => {
  console.error(error instanceof ConfigError ? error.message : error);
  process.exitCode = 1;
});
