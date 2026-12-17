import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { GateStatus } from "./sonar.js";

/** The case state machine from the PRD. */
export type CaseState =
  | "DISCOVERED"
  | "TRIAGED"
  | "FIXING"
  | "VERIFYING"
  | "PR_READY"
  | "ESCALATED"
  | "REPORTED";

export const FINAL_STATES: readonly CaseState[] = ["REPORTED"];

export type CaseSource = "sonar-issue" | "sonar-hotspot" | "npm-audit";
export type Classification = "safe" | "investigate" | "human";
export type Outcome = "fixed" | "escalated" | "failed" | "skipped";

export interface CaseHistoryEntry {
  at: string;
  agent: string;
  state: CaseState;
  note?: string;
}

export interface Case {
  caseId: string;
  source: CaseSource;
  projectKey: string;
  rule: string;
  severity: string;
  file?: string;
  line?: number;
  message: string;
  /** Source-specific facts the Detective needs (npm fix info, hotspot category, ...). */
  details?: Record<string, unknown>;
  classification?: Classification;
  reason?: string;
  state: CaseState;
  attempts: number;
  branch?: string;
  commitSha?: string;
  prNumber?: number;
  prUrl?: string;
  /** GraphQL node id of the PR: marking a draft ready is GraphQL-only. */
  prNodeId?: string;
  prState?: "draft" | "ready" | "closed";
  /** The commit whose build and tests passed, so a restart does not run them again. */
  checkedSha?: string;
  /** When the branch was last pushed: a SonarQube analysis older than this is stale. */
  pushedAt?: string;
  gate?: GateStatus;
  /** Why the last verification failed, for the Vigilante's next attempt. */
  failure?: string;
  tirionLog?: string;
  outcome?: Outcome;
  /** The Dawn Briefing that reported this case (reports/dawn-<date>.md). */
  reportedIn?: string;
  discoveredAt: string;
  updatedAt: string;
  history: CaseHistoryEntry[];
}

export type NewCase = Omit<Case, "state" | "attempts" | "discoveredAt" | "updatedAt" | "history">;

/** Case ids contain ':' (and '/' or '@' for npm packages), which Windows forbids in file names. */
export function caseFileName(caseId: string): string {
  return `${encodeURIComponent(caseId)}.json`;
}

/** One JSON file per case under `<stateDir>/cases`. Writes are atomic (temp file, then rename). */
export class CaseStore {
  readonly dir: string;

  constructor(stateDir: string) {
    this.dir = path.join(stateDir, "cases");
  }

  private file(caseId: string): string {
    return path.join(this.dir, caseFileName(caseId));
  }

  async get(caseId: string): Promise<Case | undefined> {
    try {
      return JSON.parse(await readFile(this.file(caseId), "utf8")) as Case;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async has(caseId: string): Promise<boolean> {
    return (await this.get(caseId)) !== undefined;
  }

  async list(): Promise<Case[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const cases = await Promise.all(
      names
        .filter((name) => name.endsWith(".json"))
        .map(async (name) => JSON.parse(await readFile(path.join(this.dir, name), "utf8")) as Case),
    );
    return cases.sort((a, b) => a.discoveredAt.localeCompare(b.discoveredAt) || a.caseId.localeCompare(b.caseId));
  }

  async save(record: Case): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const target = this.file(record.caseId);
    const temp = `${target}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(record, null, 2) + "\n", "utf8");
    await rename(temp, target);
  }

  /** Move a case to a new state, apply field changes, record the history entry, and save before returning. */
  async transition(
    record: Case,
    state: CaseState,
    agent: string,
    note?: string,
    patch: Partial<Omit<Case, "caseId" | "state" | "history">> = {},
    now = new Date(),
  ): Promise<Case> {
    const at = now.toISOString();
    const next: Case = {
      ...record,
      ...patch,
      state,
      updatedAt: at,
      history: [...record.history, { at, agent, state, ...(note ? { note } : {}) }],
    };
    await this.save(next);
    return next;
  }

  /** Create a DISCOVERED case unless one already exists. Returns true when it was new. */
  async createIfNew(fresh: NewCase, agent: string, now = new Date()): Promise<boolean> {
    if (await this.has(fresh.caseId)) return false;
    const at = now.toISOString();
    await this.save({
      ...fresh,
      state: "DISCOVERED",
      attempts: 0,
      discoveredAt: at,
      updatedAt: at,
      history: [{ at, agent, state: "DISCOVERED" }],
    });
    return true;
  }
}
