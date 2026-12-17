// Triage every new case on Omega: `npm run detective`.
import path from "node:path";
import { CaseStore } from "./cases.js";
import { ConfigError, loadPatrolConfig, secretValues } from "./config.js";
import { defineDetective, DETECTIVE } from "./crew/detective.js";
import { createModelChain, modelChain } from "./models.js";
import { startHarness } from "./omega.js";
import { PatrolLog } from "./patrol-log.js";

async function main() {
  const config = loadPatrolConfig();
  const log = new PatrolLog(config.runsDir, secretValues());
  const models = modelChain();
  const harness = await startHarness("gargoyle", path.join(config.stateDir, "omega"));

  try {
    const ask = createModelChain({
      models,
      onSwitch: (from, to, error) =>
        log.write({ agent: DETECTIVE, step: "model-switch", result: to ? `${from} -> ${to}` : `${from} failed, no model left`, error }),
    });
    const detective = defineDetective(harness, {
      targetRepoPath: config.targetRepoPath,
      store: new CaseStore(config.stateDir),
      log,
      ask,
    });

    log.write({ agent: DETECTIVE, step: "start", result: models.length ? `models: ${models.join(", ")}` : "rules only (no DETECTIVE_MODELS)" });
    const result = await detective.start();
    if (result.error || !result.value) {
      log.write({ agent: DETECTIVE, step: "end", result: `process ${result.record.status}`, error: result.error?.message });
      process.exitCode = 1;
      return;
    }
    const { triaged, safe, investigate, human, byModel } = result.value;
    log.write({
      agent: DETECTIVE,
      step: "end",
      result: `${triaged} triaged: ${safe} safe, ${investigate} investigate, ${human} for a human (${byModel} by model)`,
    });
  } finally {
    await harness.stop();
  }
}

main().catch((error) => {
  console.error(error instanceof ConfigError ? error.message : error);
  process.exitCode = 1;
});
