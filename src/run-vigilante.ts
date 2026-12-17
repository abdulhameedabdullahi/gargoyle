// Fix the next case with Tirion, on Omega: `npm run vigilante`.
import path from "node:path";
import { CaseStore } from "./cases.js";
import { ConfigError, loadPatrolConfig, secretValues } from "./config.js";
import { defineVigilante, VIGILANTE } from "./crew/vigilante.js";
import { Git } from "./git.js";
import { startHarness } from "./omega.js";
import { PatrolLog } from "./patrol-log.js";
import { loadTirionConfig, routeName } from "./tirion.js";

async function main() {
  const config = loadPatrolConfig();
  const log = new PatrolLog(config.runsDir, secretValues());
  const tirion = loadTirionConfig();
  const harness = await startHarness("gargoyle", path.join(config.stateDir, "omega"));

  try {
    const vigilante = defineVigilante(harness, {
      repoPath: config.targetRepoPath,
      git: new Git(config.targetRepoPath),
      baseBranch: config.baseBranch,
      tirionLogDir: path.join(config.runsDir, "tirion"),
      tirion,
      store: new CaseStore(config.stateDir),
      log,
    });

    log.write({ agent: VIGILANTE, step: "start", result: `tirion at ${tirion.command}, routes: ${tirion.routes.length ? tirion.routes.map(routeName).join(", ") : "Tirion's default"}` });
    const result = await vigilante.start();
    if (result.error || !result.value) {
      log.write({ agent: VIGILANTE, step: "end", result: `process ${result.record.status}`, error: result.error?.message });
      process.exitCode = 1;
      return;
    }
    const value = result.value;
    log.write({
      agent: VIGILANTE,
      step: "end",
      result: value.status === "idle" ? "no case to fix" : value.status === "committed" ? `committed ${value.commitSha.slice(0, 7)}` : `${value.status}: ${value.reason}`,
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
