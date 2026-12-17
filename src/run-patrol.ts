// The overnight patrol: `npm run patrol [-- --hours 6] [-- --fresh]`.
// Ctrl+C once stops after the current step (a restart resumes the night); twice stops at once.
import path from "node:path";
import { CaseStore } from "./cases.js";
import { ConfigError, loadGitHubConfig, loadPatrolConfig, secretValues } from "./config.js";
import { defineDetective, DETECTIVE } from "./crew/detective.js";
import { defineLookout } from "./crew/lookout.js";
import { defineSteward } from "./crew/steward.js";
import { defineVigilante } from "./crew/vigilante.js";
import { defineWarden, parseChecks } from "./crew/warden.js";
import { Git } from "./git.js";
import { gitAuthEnv, GitHubClient, remoteIsRepo } from "./github.js";
import { createModelChain, modelChain } from "./models.js";
import { npmAudit } from "./npm-audit.js";
import { runNpm } from "./npm.js";
import { startHarness } from "./omega.js";
import { CheckpointFile, DEFAULT_OPTIONS, openNight, PATROL, realClock, runPatrol, type Crew, type PatrolOptions } from "./patrol.js";
import { PatrolLog } from "./patrol-log.js";
import { SonarClient } from "./sonar.js";
import { loadTirionConfig } from "./tirion.js";

function numberEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function patrolOptions(): PatrolOptions {
  const arg = (flag: string) => {
    const i = process.argv.indexOf(flag);
    return i === -1 ? undefined : process.argv[i + 1];
  };
  const hours = Number(arg("--hours") ?? process.env.PATROL_HOURS);
  return {
    hours: Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_OPTIONS.hours,
    scanIntervalMs: numberEnv("SCAN_INTERVAL_MINUTES", 30) * 60_000,
    heartbeatMs: numberEnv("HEARTBEAT_MINUTES", 10) * 60_000,
    quotaBackoffMs: numberEnv("QUOTA_BACKOFF_MINUTES", 20) * 60_000,
    pendingRetryMs: numberEnv("PENDING_RETRY_MINUTES", 10) * 60_000,
    fresh: process.argv.includes("--fresh"),
  };
}

async function main() {
  const config = loadPatrolConfig();
  const github = loadGitHubConfig();
  const options = patrolOptions();
  const secrets = secretValues();
  const checkpoints = new CheckpointFile(path.join(config.stateDir, "patrol.json"));
  const { checkpoint, resumed } = await openNight(checkpoints, options, realClock);
  // The log is named after the night's start, so a restart after midnight keeps writing to it.
  const log = new PatrolLog(config.runsDir, secrets, new Date(checkpoint.night));
  const harness = await startHarness("gargoyle", path.join(config.stateDir, "omega"));

  const store = new CaseStore(config.stateDir);
  const sonar = new SonarClient(config.sonar);
  const git = new Git(config.targetRepoPath);
  const tirion = loadTirionConfig();
  const gh = new GitHubClient(github.token, github.repo);
  const ask = createModelChain({
    models: modelChain(),
    onSwitch: (from, to, error) => log.write({ agent: DETECTIVE, step: "model-switch", result: to ? `${from} -> ${to}` : `${from} failed, no model left`, error }),
  });

  /** Start one agent process and return its value; a failed process throws so the patrol logs it. */
  const run = async <T>(handle: { start(): Promise<{ value?: T; error?: Error; record: { status: string } }> }): Promise<T> => {
    const result = await handle.start();
    if (result.error || result.value === undefined) throw result.error ?? new Error(`agent process ${result.record.status}`);
    return result.value;
  };

  const vigilanteDeps = { repoPath: config.targetRepoPath, git, baseBranch: config.baseBranch, tirionLogDir: path.join(config.runsDir, "tirion"), tirion, store, log };
  const wardenDeps = {
    repoPath: config.targetRepoPath,
    git,
    baseBranch: config.baseBranch,
    remoteAllowed: (url: string) => remoteIsRepo(url, github.repo),
    pushEnv: gitAuthEnv(github.token),
    github: gh,
    sonar,
    checks: parseChecks(process.env.TARGET_CHECKS),
    npm: (args: string[], cwd: string, signal?: AbortSignal) => runNpm(args, cwd, { signal }),
    store,
    log,
    gateTimeoutMs: numberEnv("GATE_TIMEOUT_MINUTES", 20) * 60_000,
  };
  const crew: Crew = {
    lookout: () => run(defineLookout(harness, { projectKey: config.sonar.projectKey, targetRepoPath: config.targetRepoPath, sonar, audit: npmAudit, store, log })),
    detective: () => run(defineDetective(harness, { targetRepoPath: config.targetRepoPath, store, log, ask })),
    vigilante: (caseId) => run(defineVigilante(harness, vigilanteDeps, { caseId })),
    warden: (caseId) => run(defineWarden(harness, wardenDeps, { caseId })),
    steward: () =>
      run(
        defineSteward(harness, {
          store,
          log,
          patrolLogs: [log.file],
          reportsDir: path.resolve(process.env.GARGOYLE_REPORTS_DIR?.trim() || "reports"),
          district: process.env.DISTRICT_NAME?.trim() || config.sonar.projectKey,
          secrets,
        }),
      ),
  };

  // Stop: the first Ctrl+C finishes the current step, the second exits now.
  const stop = new AbortController();
  let stops = 0;
  const onSignal = () => {
    stops++;
    if (stops === 1) {
      log.write({ agent: PATROL, step: "signal", result: "stop requested; finishing the current step" });
      stop.abort();
    } else {
      process.exit(130);
    }
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  // Long steps (a Tirion fix, a gate wait) can be quiet for a while: keep the log's pulse going.
  const pulse = setInterval(async () => {
    if (Date.now() - log.lastWriteAt < options.heartbeatMs) return;
    const current = await checkpoints.load().catch(() => undefined);
    log.write({ agent: PATROL, step: "heartbeat", result: current?.step ? `working: ${current.step}` : "on watch", ...(current?.caseId ? { caseId: current.caseId } : {}) });
  }, 60_000);

  try {
    const night = harness.defineAgentProcess<string | undefined>({
      name: "night-watch",
      duty: "Run the crew from dusk to dawn, one case at a time, and leave the Dawn Briefing.",
      scopes: ["crew:run", "cases:write"],
      budget: { maxWallMs: Date.parse(checkpoint.dawn) - Date.now() + 2 * 3600_000 },
      main: (ctx) => {
        ctx.signal.addEventListener("abort", () => stop.abort(), { once: true });
        return runPatrol({
          crew,
          store,
          log,
          checkpoints,
          checkpoint,
          resumed,
          options,
          signal: stop.signal,
          onCheckpoint: (cp) =>
            ctx.memory.append(
              { text: cp.step ? `checkpoint: ${cp.step}${cp.caseId ? ` ${cp.caseId}` : ""}` : "checkpoint: between steps", data: { ...cp } },
              { kind: "observe", tags: ["checkpoint"] },
            ),
        });
      },
    });
    const result = await night.start();
    if (result.error) {
      log.write({ agent: PATROL, step: "end", result: `night-watch ${result.record.status}`, error: result.error.message });
      process.exitCode = 1;
    }
  } finally {
    clearInterval(pulse);
    await harness.stop();
  }
}

main().catch((error) => {
  console.error(error instanceof ConfigError ? error.message : error);
  process.exitCode = 1;
});
