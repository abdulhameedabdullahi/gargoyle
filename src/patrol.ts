// The night patrol: Lookout and Detective scan, then cases move one at a time through the Vigilante
// and the Warden until the queue is empty; the Lookout scans again every 30 minutes until dawn, when
// the Steward writes the briefing. Every step is checkpointed first, so a restart resumes it.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Case, CaseStore } from "./cases.js";
import type { PatrolLog } from "./patrol-log.js";

export const PATROL = "patrol";

export type PatrolStep = "scan" | "triage" | "fix" | "verify" | "briefing";

export interface PatrolCheckpoint {
  /** When the night started (names the patrol log). */
  night: string;
  dawn: string;
  restarts: number;
  /** The step in progress, written before it starts. */
  step?: PatrolStep;
  caseId?: string;
  /** The district a scan step is for. */
  district?: string;
  nextScanAt?: string;
  /** No Tirion route had quota: no fix starts before this time. */
  fixBlockedUntil?: string;
  /** Cases whose quality gate was not analysed yet, and when to look again. */
  pendingUntil: Record<string, string>;
  finished?: boolean;
}

/** One agent run. Each returns what its Omega agent process returned. Scans name their district. */
export interface Crew {
  lookout(projectKey: string): Promise<{ queued: string[] }>;
  detective(projectKey: string): Promise<{ triaged: number }>;
  vigilante(caseId: string): Promise<{ status: string; reason?: string }>;
  warden(caseId: string): Promise<{ status: string; reason?: string }>;
  steward(): Promise<{ file: string }>;
}

export interface Clock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
    }),
};

export interface PatrolOptions {
  hours: number;
  scanIntervalMs: number;
  heartbeatMs: number;
  /** How long to wait after every Tirion route ran out of quota. */
  quotaBackoffMs: number;
  /** How long to wait before looking at a pending quality gate again. */
  pendingRetryMs: number;
  /** Start a new night even if an unfinished one is checkpointed. */
  fresh?: boolean;
}

export const DEFAULT_OPTIONS: PatrolOptions = {
  hours: 6,
  scanIntervalMs: 30 * 60_000,
  heartbeatMs: 10 * 60_000,
  quotaBackoffMs: 20 * 60_000,
  pendingRetryMs: 10 * 60_000,
};

export class CheckpointFile {
  constructor(readonly file: string) {}

  async load(): Promise<PatrolCheckpoint | undefined> {
    try {
      return JSON.parse(await readFile(this.file, "utf8")) as PatrolCheckpoint;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async save(checkpoint: PatrolCheckpoint): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(checkpoint, null, 2) + "\n", "utf8");
    await rename(temp, this.file);
  }
}

/** Load tonight's checkpoint, or start a new night. A restart before dawn continues the same night. */
export async function openNight(file: CheckpointFile, options: PatrolOptions, clock: Clock): Promise<{ checkpoint: PatrolCheckpoint; resumed: boolean }> {
  const saved = await file.load();
  const now = clock.now();
  if (saved && !saved.finished && !options.fresh && Date.parse(saved.dawn) > now) {
    const checkpoint = { ...saved, restarts: saved.restarts + 1 };
    await file.save(checkpoint);
    return { checkpoint, resumed: true };
  }
  const checkpoint: PatrolCheckpoint = {
    night: new Date(now).toISOString(),
    dawn: new Date(now + options.hours * 3600_000).toISOString(),
    restarts: 0,
    pendingUntil: {},
  };
  await file.save(checkpoint);
  return { checkpoint, resumed: false };
}

export interface PatrolDeps {
  crew: Crew;
  /** SonarQube project keys of the districts, in priority order. */
  districts: string[];
  store: CaseStore;
  log: PatrolLog;
  checkpoints: CheckpointFile;
  checkpoint: PatrolCheckpoint;
  resumed: boolean;
  options: PatrolOptions;
  clock?: Clock;
  signal?: AbortSignal;
  /** Called after every checkpoint write (the Omega process mirrors it into its memory). */
  onCheckpoint?: (checkpoint: PatrolCheckpoint) => void;
}

const WORKABLE: readonly Case["state"][] = ["TRIAGED", "FIXING", "VERIFYING"];

function queueCounts(cases: Case[]) {
  const counts: Record<string, number> = {};
  for (const c of cases) counts[c.state] = (counts[c.state] ?? 0) + 1;
  return counts;
}

/** Run the night until dawn (or until stopped). Resolves with the briefing file, or undefined when stopped early. */
export async function runPatrol(deps: PatrolDeps): Promise<string | undefined> {
  const { crew, store, log, checkpoints, options, signal } = deps;
  const clock = deps.clock ?? realClock;
  const cp = deps.checkpoint;
  const dawn = Date.parse(cp.dawn);
  const iso = (ms: number) => new Date(ms).toISOString();

  const save = async (patch: Partial<PatrolCheckpoint>) => {
    Object.assign(cp, patch);
    await checkpoints.save(cp);
    deps.onCheckpoint?.({ ...cp });
  };

  if (deps.resumed) {
    log.write({
      agent: PATROL,
      step: "resume",
      result: `RESUMED patrol (restart ${cp.restarts}) ${cp.step ? `at step ${cp.step}${cp.caseId ? ` of case ${cp.caseId}` : cp.district ? ` of district ${cp.district}` : ""}` : "between steps"}; dawn at ${new Date(dawn).toLocaleTimeString()}`,
      ...(cp.caseId ? { caseId: cp.caseId } : {}),
    });
  } else {
    log.write({ agent: PATROL, step: "start", result: `night patrol until ${new Date(dawn).toLocaleString()}` });
  }

  let failures = 0;
  /** Run one step with its checkpoint written first. A thrown error is logged, never fatal. */
  const step = async <T>(name: PatrolStep, caseId: string | undefined, run: () => Promise<T>, district?: string): Promise<T | undefined> => {
    await save({ step: name, caseId, district });
    try {
      const result = await run();
      failures = 0;
      await save({ step: undefined, caseId: undefined, district: undefined });
      return result;
    } catch (error) {
      failures++;
      const backoff = Math.min(15 * 60_000, 30_000 * 2 ** (failures - 1));
      log.write({ agent: PATROL, step: name, result: "error", error: error instanceof Error ? error.message : String(error), ...(caseId ? { caseId } : {}), retryInMs: backoff });
      await clock.sleep(backoff, signal);
      return undefined;
    }
  };

  while (!signal?.aborted && clock.now() < dawn) {
    const now = clock.now();

    if (!cp.nextScanAt || now >= Date.parse(cp.nextScanAt)) {
      // A later district is scanned only when every earlier one has nothing left to work on.
      for (const district of deps.districts) {
        await step("scan", undefined, () => crew.lookout(district), district);
        await step("triage", undefined, () => crew.detective(district), district);
        const workable = (await store.list()).some((c) => c.projectKey === district && WORKABLE.includes(c.state));
        if (workable) break;
        if (district !== deps.districts.at(-1)) {
          log.write({ agent: PATROL, step: "district", result: `${district} has nothing to fix; moving on to the next district` });
        }
      }
      await save({ nextScanAt: iso(clock.now() + options.scanIntervalMs) });
      continue;
    }

    // One case at a time: finish verifying a fix before starting the next one. Earlier districts first.
    const rank = (c: Case) => {
      const index = deps.districts.indexOf(c.projectKey);
      return index === -1 ? deps.districts.length : index;
    };
    const cases = (await store.list()).sort((a, b) => rank(a) - rank(b));
    const verifying = cases
      .filter((c) => c.state === "VERIFYING" && !(cp.pendingUntil[c.caseId] && Date.parse(cp.pendingUntil[c.caseId]!) > now))
      .sort((a, b) => rank(a) - rank(b) || a.updatedAt.localeCompare(b.updatedAt))[0];
    if (verifying) {
      const result = await step("verify", verifying.caseId, () => crew.warden(verifying.caseId));
      const pendingUntil = { ...cp.pendingUntil };
      if (result?.status === "pending") pendingUntil[verifying.caseId] = iso(clock.now() + options.pendingRetryMs);
      else delete pendingUntil[verifying.caseId];
      await save({ pendingUntil });
      continue;
    }

    const fixable = cases.find((c) => c.state === "FIXING") ?? cases.find((c) => c.state === "TRIAGED");
    const fixBlocked = cp.fixBlockedUntil && Date.parse(cp.fixBlockedUntil) > now;
    if (fixable && !fixBlocked) {
      const result = await step("fix", fixable.caseId, () => crew.vigilante(fixable.caseId));
      if (result?.status === "deferred") {
        await save({ fixBlockedUntil: iso(clock.now() + options.quotaBackoffMs) });
        log.write({ agent: PATROL, step: "wait", result: `no model has quota; fixes resume at ${new Date(clock.now() + options.quotaBackoffMs).toLocaleTimeString()}` });
      }
      continue;
    }

    // Idle: sleep until the next thing is due, writing a heartbeat at least every heartbeatMs.
    const due = [
      Date.parse(cp.nextScanAt),
      dawn,
      ...(fixable && cp.fixBlockedUntil ? [Date.parse(cp.fixBlockedUntil)] : []),
      ...Object.values(cp.pendingUntil).map((t) => Date.parse(t)),
      log.lastWriteAt + options.heartbeatMs,
    ];
    const wake = Math.max(now + 1_000, Math.min(...due));
    if (clock.now() >= log.lastWriteAt + options.heartbeatMs) {
      log.write({ agent: PATROL, step: "heartbeat", result: "on watch", queue: queueCounts(cases), nextScanAt: cp.nextScanAt });
      continue;
    }
    await clock.sleep(wake - now, signal);
  }

  if (signal?.aborted) {
    log.write({ agent: PATROL, step: "stop", result: "patrol stopped before dawn; a restart resumes this night" });
    return undefined;
  }

  let briefing: { file: string } | undefined;
  for (let attempt = 1; attempt <= 3 && !briefing; attempt++) {
    briefing = await step("briefing", undefined, () => crew.steward());
  }
  await save({ finished: true });
  log.write({ agent: PATROL, step: "dawn", result: briefing ? `briefing at ${briefing.file}` : "dawn, but the briefing failed (see above)" });
  return briefing?.file;
}
