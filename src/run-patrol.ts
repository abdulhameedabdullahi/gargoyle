// The overnight patrol: `npm run patrol [-- --hours 6] [-- --fresh]`.
// Ctrl+C once stops after the current step (a restart resumes the night); twice stops at once.
import path from "node:path";
import { CaseStore } from "./cases.js";
import { ConfigError, loadDirs, loadDistricts, secretValues } from "./config.js";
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
  const { stateDir, runsDir } = loadDirs();
  const districts = loadDistricts();
  const options = patrolOptions();
  const secrets = [...new Set([...secretValues(), ...districts.map((d) => d.githubToken)])];
  const checkpoints = new CheckpointFile(path.join(stateDir, "patrol.json"));
  const { checkpoint, resumed } = await openNight(checkpoints, options, realClock);
  // The log is named after the night's start, so a restart after midnight keeps writing to it.
  const log = new PatrolLog(runsDir, secrets, new Date(checkpoint.night));
  const harness = await startHarness("gargoyle", path.join(stateDir, "omega"));

  const store = new CaseStore(stateDir);
  const tirion = loadTirionConfig();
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

  // Everything the crew needs for one district, keyed by its SonarQube project key.
  const crews = new Map(
    districts.map((district) => {
      const git = new Git(district.repoPath);
      const sonar = new SonarClient(district.sonar);
      return [
        district.sonar.projectKey,
        {
          district,
          lookout: { projectKey: district.sonar.projectKey, targetRepoPath: district.repoPath, sonar, audit: npmAudit, store, log },
          detective: { targetRepoPath: district.repoPath, projectKey: district.sonar.projectKey, store, log, ask },
          vigilante: { repoPath: district.repoPath, git, baseBranch: district.baseBranch, tirionLogDir: path.join(runsDir, "tirion"), tirion, store, log },
          warden: {
            repoPath: district.repoPath,
            git,
            baseBranch: district.baseBranch,
            remoteAllowed: (url: string) => remoteIsRepo(url, district.githubRepo),
            pushEnv: gitAuthEnv(district.githubToken),
            github: new GitHubClient(district.githubToken, district.githubRepo),
            sonar,
            checks: parseChecks(process.env.TARGET_CHECKS),
            npm: (args: string[], cwd: string, signal?: AbortSignal) => runNpm(args, cwd, { signal }),
            store,
            log,
            gateTimeoutMs: numberEnv("GATE_TIMEOUT_MINUTES", 20) * 60_000,
          },
        },
      ] as const;
    }),
  );
  const crewFor = (projectKey: string) => {
    const found = crews.get(projectKey);
    if (!found) throw new Error(`No district is configured for SonarQube project ${projectKey}.`);
    return found;
  };
  const crewForCase = async (caseId: string) => {
    const record = await store.get(caseId);
    if (!record) throw new Error(`No case file for ${caseId}.`);
    return crewFor(record.projectKey);
  };

  const crew: Crew = {
    lookout: (projectKey) => run(defineLookout(harness, crewFor(projectKey).lookout)),
    detective: (projectKey) => run(defineDetective(harness, crewFor(projectKey).detective)),
    vigilante: async (caseId) => run(defineVigilante(harness, (await crewForCase(caseId)).vigilante, { caseId })),
    warden: async (caseId) => run(defineWarden(harness, (await crewForCase(caseId)).warden, { caseId })),
    steward: () =>
      run(
        defineSteward(harness, {
          store,
          log,
          patrolLogs: [log.file],
          reportsDir: path.resolve(process.env.GARGOYLE_REPORTS_DIR?.trim() || "reports"),
          district: districts.map((d) => d.name),
          districtNames: Object.fromEntries(districts.map((d) => [d.sonar.projectKey, d.name])),
          secrets,
        }),
      ),
  };
  log.write({ agent: PATROL, step: "districts", result: districts.map((d, i) => `${i + 1}. ${d.name} (${d.githubRepo})`).join(", ") });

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
          districts: districts.map((d) => d.sonar.projectKey),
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
