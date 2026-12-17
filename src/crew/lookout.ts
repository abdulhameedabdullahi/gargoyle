// The Lookout: pulls open security findings from SonarQube and npm audit, and queues new ones as cases.
// Plain code, no model.
import type { HarnessHandle } from "@future-agi/omega-sdk";
import type { CaseStore, NewCase } from "../cases.js";
import type { NpmFinding } from "../npm-audit.js";
import type { PatrolLog } from "../patrol-log.js";
import { fileOf, securitySeverity, type SonarClient } from "../sonar.js";

export const LOOKOUT = "lookout";

export interface LookoutDeps {
  projectKey: string;
  targetRepoPath: string;
  sonar: Pick<SonarClient, "securityIssues" | "hotspotsToReview">;
  audit: (repoPath: string) => Promise<NpmFinding[]>;
  store: CaseStore;
  log: PatrolLog;
}

export interface SourceSummary {
  found: number;
  queued: number;
  error?: string;
}

export interface ScanSummary {
  issues: SourceSummary;
  hotspots: SourceSummary;
  npm: SourceSummary;
  queued: string[];
}

export function npmCase(projectKey: string, finding: NpmFinding): NewCase {
  const advisory = finding.advisories[0]?.title;
  const message = advisory
    ? `${finding.package} ${finding.range}: ${advisory}`
    : `${finding.package} ${finding.range} is vulnerable through ${finding.viaPackages.join(", ") || "a dependency"}`;
  return {
    caseId: `${projectKey}:npm:${finding.package}`,
    source: "npm-audit",
    projectKey,
    rule: "npm-audit",
    severity: finding.severity.toUpperCase(),
    file: "package.json",
    message,
    details: {
      package: finding.package,
      range: finding.range,
      isDirect: finding.isDirect,
      advisories: finding.advisories,
      viaPackages: finding.viaPackages,
      fixAvailable: finding.fixAvailable,
      fixPackage: finding.fixPackage,
      fixVersion: finding.fixVersion,
      fixIsSemVerMajor: finding.fixIsSemVerMajor,
    },
  };
}

/** One scan of every source. A failing source is logged and reported; the others still run. */
export async function lookoutScan(deps: LookoutDeps): Promise<ScanSummary> {
  const { projectKey, store, log } = deps;
  const summary: ScanSummary = {
    issues: { found: 0, queued: 0 },
    hotspots: { found: 0, queued: 0 },
    npm: { found: 0, queued: 0 },
    queued: [],
  };

  const queue = async (bucket: SourceSummary, fresh: NewCase) => {
    bucket.found++;
    if (await store.createIfNew(fresh, LOOKOUT)) {
      bucket.queued++;
      summary.queued.push(fresh.caseId);
      log.write({ agent: LOOKOUT, step: "queue", caseId: fresh.caseId, result: `${fresh.severity} ${fresh.rule} ${fresh.file ?? ""}`.trim() });
    }
  };

  const source = async (name: string, bucket: SourceSummary, run: () => Promise<void>) => {
    try {
      await run();
      log.write({ agent: LOOKOUT, step: `scan-${name}`, result: `${bucket.found} found, ${bucket.queued} new` });
    } catch (error) {
      bucket.error = error instanceof Error ? error.message : String(error);
      log.write({ agent: LOOKOUT, step: `scan-${name}`, result: "error", error: bucket.error });
    }
  };

  await source("issues", summary.issues, async () => {
    const { issues } = await deps.sonar.securityIssues();
    for (const issue of issues) {
      await queue(summary.issues, {
        caseId: `${projectKey}:${issue.key}`,
        source: "sonar-issue",
        projectKey,
        rule: issue.rule,
        severity: securitySeverity(issue),
        file: fileOf(issue.component),
        line: issue.line,
        message: issue.message,
      });
    }
  });

  await source("hotspots", summary.hotspots, async () => {
    for (const hotspot of await deps.sonar.hotspotsToReview()) {
      await queue(summary.hotspots, {
        caseId: `${projectKey}:${hotspot.key}`,
        source: "sonar-hotspot",
        projectKey,
        rule: hotspot.ruleKey ?? `hotspot:${hotspot.securityCategory}`,
        severity: hotspot.vulnerabilityProbability,
        file: fileOf(hotspot.component),
        line: hotspot.line,
        message: hotspot.message,
        details: { securityCategory: hotspot.securityCategory },
      });
    }
  });

  await source("npm", summary.npm, async () => {
    for (const finding of await deps.audit(deps.targetRepoPath)) {
      await queue(summary.npm, npmCase(projectKey, finding));
    }
  });

  return summary;
}

/** The Lookout as an Omega agent process: one scan per start(), recorded in its scoped memory. */
export function defineLookout(harness: HarnessHandle, deps: LookoutDeps) {
  return harness.defineAgentProcess<ScanSummary>({
    name: LOOKOUT,
    duty: "Pull open security findings from SonarQube and npm audit; queue each new one as a case.",
    scopes: ["sonar:read", "npm:audit", "cases:write"],
    main: async (ctx) => {
      const summary = await lookoutScan(deps);
      ctx.memory.append(
        {
          text: `Scan queued ${summary.queued.length} new case(s).`,
          data: { issues: summary.issues, hotspots: summary.hotspots, npm: summary.npm, queued: summary.queued },
        },
        { kind: "observe", tags: ["scan"] },
      );
      return summary;
    },
  });
}
