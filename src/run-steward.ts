// Write the Dawn Briefing on Omega: `npm run steward [-- --log runs/patrol-<date>.log]`.
import { readdirSync } from "node:fs";
import path from "node:path";
import { CaseStore } from "./cases.js";
import { ConfigError, loadPatrolConfig, secretValues } from "./config.js";
import { defineSteward, STEWARD } from "./crew/steward.js";
import { startHarness } from "./omega.js";
import { PatrolLog } from "./patrol-log.js";

function latestPatrolLog(runsDir: string): string[] {
  const logs = readdirSync(runsDir).filter((name) => /^patrol-\d{4}-\d{2}-\d{2}\.log$/.test(name)).sort();
  return logs.length ? [path.join(runsDir, logs.at(-1)!)] : [];
}

async function main() {
  const config = loadPatrolConfig();
  const flag = process.argv.indexOf("--log");
  const patrolLogs = flag !== -1 && process.argv[flag + 1] ? [path.resolve(process.argv[flag + 1]!)] : latestPatrolLog(config.runsDir);
  const log = new PatrolLog(config.runsDir, secretValues());
  const harness = await startHarness("gargoyle", path.join(config.stateDir, "omega"));

  try {
    const steward = defineSteward(harness, {
      store: new CaseStore(config.stateDir),
      log,
      patrolLogs,
      reportsDir: path.resolve(process.env.GARGOYLE_REPORTS_DIR?.trim() || "reports"),
      district: process.env.DISTRICT_NAME?.trim() || config.sonar.projectKey,
      secrets: secretValues(),
    });
    const result = await steward.start();
    if (result.error || !result.value) {
      log.write({ agent: STEWARD, step: "end", result: `process ${result.record.status}`, error: result.error?.message });
      process.exitCode = 1;
      return;
    }
    console.log(`\n${result.value.markdown}`);
  } finally {
    await harness.stop();
  }
}

main().catch((error) => {
  console.error(error instanceof ConfigError ? error.message : error);
  process.exitCode = 1;
});
