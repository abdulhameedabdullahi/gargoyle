// One Lookout scan on Omega: `npm run lookout`.
import path from "node:path";
import { CaseStore } from "./cases.js";
import { ConfigError, loadPatrolConfig, secretValues } from "./config.js";
import { defineLookout, LOOKOUT } from "./crew/lookout.js";
import { npmAudit } from "./npm-audit.js";
import { startHarness } from "./omega.js";
import { PatrolLog } from "./patrol-log.js";
import { SonarClient } from "./sonar.js";

async function main() {
  const config = loadPatrolConfig();
  const log = new PatrolLog(config.runsDir, secretValues());
  const harness = await startHarness("gargoyle", path.join(config.stateDir, "omega"));

  try {
    const lookout = defineLookout(harness, {
      projectKey: config.sonar.projectKey,
      targetRepoPath: config.targetRepoPath,
      sonar: new SonarClient(config.sonar),
      audit: npmAudit,
      store: new CaseStore(config.stateDir),
      log,
    });

    log.write({ agent: LOOKOUT, step: "start", result: `patrolling ${config.sonar.projectKey}` });
    const result = await lookout.start();
    if (result.error || !result.value) {
      log.write({ agent: LOOKOUT, step: "end", result: `process ${result.record.status}`, error: result.error?.message });
      process.exitCode = 1;
      return;
    }

    const { issues, hotspots, npm, queued } = result.value;
    log.write({
      agent: LOOKOUT,
      step: "end",
      result: `${queued.length} new case(s): ${issues.found} issues, ${hotspots.found} hotspots, ${npm.found} npm`,
    });
    if (issues.error || hotspots.error || npm.error) process.exitCode = 1;
  } finally {
    await harness.stop();
  }
}

main().catch((error) => {
  console.error(error instanceof ConfigError ? error.message : error);
  process.exitCode = 1;
});
