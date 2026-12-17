import type { SonarConfig } from "./config.js";

const PAGE_SIZE = 500;
const MAX_ATTEMPTS = 5;

export interface SonarIssue {
  key: string;
  rule: string;
  severity?: string;
  component: string;
  line?: number;
  message: string;
  type?: string;
  impacts?: { softwareQuality: string; severity: string }[];
}

export interface SonarHotspot {
  key: string;
  component: string;
  line?: number;
  message: string;
  vulnerabilityProbability: string;
  securityCategory: string;
  ruleKey?: string;
}

export interface GateCondition {
  status: string;
  metricKey: string;
  comparator?: string;
  errorThreshold?: string;
  actualValue?: string;
}

export interface GateStatus {
  status: "OK" | "WARN" | "ERROR" | "NONE";
  conditions: GateCondition[];
}

export interface PullRequestAnalysis {
  analysisDate: string;
  commitSha?: string;
  gateStatus?: string;
}

export class SonarApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

interface Paging {
  pageIndex: number;
  pageSize: number;
  total: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class SonarClient {
  constructor(private readonly config: SonarConfig) {}

  /** GET a Web API path, retrying with backoff on 429 and 5xx. The token never appears in errors. */
  private async get<T>(path: string, params: Record<string, string | number | undefined>): Promise<T> {
    const url = new URL(this.config.baseUrl + path);
    for (const [name, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }

    for (let attempt = 1; ; attempt++) {
      let response: Response;
      try {
        response = await fetch(url, {
          headers: { Authorization: `Bearer ${this.config.token}`, Accept: "application/json" },
        });
      } catch (error) {
        if (attempt >= MAX_ATTEMPTS) throw error;
        await sleep(backoffMs(attempt));
        continue;
      }

      if (response.ok) return (await response.json()) as T;

      const retryable = response.status === 429 || response.status >= 500;
      if (retryable && attempt < MAX_ATTEMPTS) {
        const retryAfter = Number(response.headers.get("retry-after"));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoffMs(attempt));
        continue;
      }

      const body = (await response.text()).slice(0, 500);
      throw new SonarApiError(`SonarQube ${path} returned ${response.status}: ${body}`, response.status);
    }
  }

  private async paginate<T>(
    path: string,
    params: Record<string, string | number | undefined>,
    pick: (page: any) => T[],
  ): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; ; page++) {
      const result = await this.get<{ paging: Paging }>(path, { ...params, ps: PAGE_SIZE, p: page });
      items.push(...pick(result));
      const { pageIndex, pageSize, total } = result.paging;
      // SonarQube refuses to page past 10,000 results.
      if (pageIndex * pageSize >= Math.min(total, 10_000)) return items;
    }
  }

  /** Open security issues: the Clean Code impact filter first, the legacy type filter as a fallback. */
  async securityIssues(): Promise<{ issues: SonarIssue[]; filter: string }> {
    const base = {
      organization: this.config.organization,
      componentKeys: this.config.projectKey,
      resolved: "false",
    };
    try {
      const issues = await this.paginate<SonarIssue>(
        "/api/issues/search",
        { ...base, impactSoftwareQualities: "SECURITY" },
        (page) => page.issues,
      );
      return { issues, filter: "impactSoftwareQualities=SECURITY" };
    } catch (error) {
      if (!(error instanceof SonarApiError) || error.status !== 400) throw error;
      const issues = await this.paginate<SonarIssue>(
        "/api/issues/search",
        { ...base, types: "VULNERABILITY" },
        (page) => page.issues,
      );
      return { issues, filter: "types=VULNERABILITY" };
    }
  }

  async hotspotsToReview(): Promise<SonarHotspot[]> {
    return this.paginate<SonarHotspot>(
      "/api/hotspots/search",
      { projectKey: this.config.projectKey, status: "TO_REVIEW" },
      (page) => page.hotspots,
    );
  }

  /**
   * SonarQube's latest analysis of a pull request, or undefined before the first one.
   * The commit field is read when present; its exact shape on SonarQube Cloud is not yet confirmed
   * against a live response, so callers also accept an analysis dated after the push.
   */
  async pullRequestAnalysis(pullRequest: number | string): Promise<PullRequestAnalysis | undefined> {
    const result = await this.get<{ pullRequests?: any[] }>("/api/project_pull_requests/list", {
      project: this.config.projectKey,
    });
    const entry = result.pullRequests?.find((pr) => String(pr.key) === String(pullRequest));
    if (!entry || !entry.analysisDate) return undefined;
    return {
      analysisDate: entry.analysisDate,
      commitSha: entry.commit?.sha,
      gateStatus: entry.status?.qualityGateStatus,
    };
  }

  /** Quality gate of the main branch, or of a pull request when one is given. */
  async qualityGate(pullRequest?: number | string): Promise<GateStatus> {
    const result = await this.get<{ projectStatus: GateStatus }>("/api/qualitygates/project_status", {
      projectKey: this.config.projectKey,
      pullRequest,
    });
    return {
      status: result.projectStatus.status,
      conditions: result.projectStatus.conditions ?? [],
    };
  }
}

function backoffMs(attempt: number): number {
  return Math.min(60_000, 1000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 250);
}

/** "org_project:src/twilio.ts" -> "src/twilio.ts" */
export function fileOf(component: string): string {
  const colon = component.indexOf(":");
  return colon === -1 ? component : component.slice(colon + 1);
}

/** The security impact severity (Clean Code taxonomy), else the legacy severity. */
export function securitySeverity(issue: Pick<SonarIssue, "severity" | "impacts">): string {
  return issue.impacts?.find((impact) => impact.softwareQuality === "SECURITY")?.severity ?? issue.severity ?? "UNKNOWN";
}
