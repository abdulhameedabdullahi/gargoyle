import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

export interface NpmAdvisory {
  title: string;
  url?: string;
  severity: string;
  range?: string;
}

export interface NpmFinding {
  package: string;
  severity: string;
  isDirect: boolean;
  range: string;
  /** Advisories filed against this package itself. Empty when it is only vulnerable through a dependency. */
  advisories: NpmAdvisory[];
  /** Vulnerable dependencies this package is affected through. */
  viaPackages: string[];
  fixAvailable: boolean;
  /** The package to change to apply the fix (often a parent of the vulnerable one). */
  fixPackage?: string;
  fixVersion?: string;
  fixIsSemVerMajor: boolean;
}

export class NpmAuditError extends Error {}

/** Find npm's JavaScript entry point so npm runs through Node, never through a shell (npm.cmd on Windows). */
export function findNpmCli(): string {
  const candidates = [
    process.env.NPM_CLI_JS?.trim(),
    process.env.npm_execpath?.endsWith("npm-cli.js") ? process.env.npm_execpath : undefined,
    path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(path.dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  const found = candidates.find((candidate) => candidate && existsSync(candidate));
  if (!found) throw new NpmAuditError("Could not find npm-cli.js. Set NPM_CLI_JS to its full path.");
  return found;
}

/** Run `npm audit --json` in the target clone and return one finding per vulnerable package. */
export async function npmAudit(repoPath: string): Promise<NpmFinding[]> {
  const cli = findNpmCli();
  // Drop npm_* variables inherited from our own `npm run`, so they cannot change the audit of the target.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_/i.test(name)));

  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      process.execPath,
      [cli, "audit", "--json"],
      { cwd: repoPath, env, maxBuffer: 64 * 1024 * 1024, timeout: 5 * 60_000, windowsHide: true },
      (error, out, err) => {
        // npm audit exits non-zero when it finds vulnerabilities; the JSON on stdout is still the answer.
        if (out.trim()) resolve(out);
        else reject(new NpmAuditError(`npm audit produced no output: ${error?.message ?? ""} ${err}`.trim()));
      },
    );
  });

  return parseNpmAudit(stdout);
}

export function parseNpmAudit(json: string): NpmFinding[] {
  let report: any;
  try {
    report = JSON.parse(json);
  } catch {
    throw new NpmAuditError(`npm audit output is not JSON: ${json.slice(0, 200)}`);
  }
  if (report.error) {
    throw new NpmAuditError(`npm audit failed: ${report.error.code ?? ""} ${report.error.summary ?? ""}`.trim());
  }

  const findings: NpmFinding[] = [];
  for (const [name, vuln] of Object.entries<any>(report.vulnerabilities ?? {})) {
    const via: unknown[] = Array.isArray(vuln.via) ? vuln.via : [];
    const fix = vuln.fixAvailable;
    findings.push({
      package: vuln.name ?? name,
      severity: String(vuln.severity ?? "unknown"),
      isDirect: Boolean(vuln.isDirect),
      range: String(vuln.range ?? ""),
      advisories: via
        .filter((entry): entry is Record<string, any> => typeof entry === "object" && entry !== null)
        .map((entry) => ({ title: String(entry.title ?? ""), url: entry.url, severity: String(entry.severity ?? ""), range: entry.range })),
      viaPackages: via.filter((entry): entry is string => typeof entry === "string"),
      fixAvailable: Boolean(fix),
      fixPackage: typeof fix === "object" && fix ? fix.name : undefined,
      fixVersion: typeof fix === "object" && fix ? fix.version : undefined,
      fixIsSemVerMajor: typeof fix === "object" && fix ? Boolean(fix.isSemVerMajor) : false,
    });
  }
  return findings.sort((a, b) => a.package.localeCompare(b.package));
}
