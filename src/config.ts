import "dotenv/config";
import { readFileSync } from "node:fs";
import path from "node:path";

export interface SonarConfig {
  baseUrl: string;
  token: string;
  organization: string;
  projectKey: string;
}

export interface PatrolConfig {
  sonar: SonarConfig;
  /** The target clone the crew works in (never the original repo). */
  targetRepoPath: string;
  /** The branch fixes start from and PRs target. */
  baseBranch: string;
  /** Case files and Omega's durable state (git-ignored). */
  stateDir: string;
  /** Patrol logs (committed). */
  runsDir: string;
}

export class ConfigError extends Error {}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new ConfigError(`Missing environment variable ${name}. Copy .env.example to .env and fill it in.`);
  }
  return value;
}

export function loadSonarConfig(): SonarConfig {
  return {
    baseUrl: (process.env.SONAR_BASE_URL?.trim() || "https://sonarcloud.io").replace(/\/+$/, ""),
    token: required("SONAR_TOKEN"),
    organization: required("SONAR_ORG"),
    projectKey: required("SONAR_TARGET_PROJECT_KEY"),
  };
}

/** Where state and logs go; needs no target settings. */
export function loadDirs(): { stateDir: string; runsDir: string } {
  return {
    stateDir: path.resolve(process.env.GARGOYLE_STATE_DIR?.trim() || "state"),
    runsDir: path.resolve(process.env.GARGOYLE_RUNS_DIR?.trim() || "runs"),
  };
}

export function loadPatrolConfig(): PatrolConfig {
  return {
    sonar: loadSonarConfig(),
    targetRepoPath: path.resolve(required("TARGET_REPO_PATH")),
    baseBranch: process.env.TARGET_BASE_BRANCH?.trim() || "main",
    stateDir: path.resolve(process.env.GARGOYLE_STATE_DIR?.trim() || "state"),
    runsDir: path.resolve(process.env.GARGOYLE_RUNS_DIR?.trim() || "runs"),
  };
}

export interface GitHubConfig {
  token: string;
  /** "owner/repo" of the target (the district copy, never the original). */
  repo: string;
}

export function loadGitHubConfig(): GitHubConfig {
  return { token: required("GITHUB_TOKEN"), repo: required("GITHUB_TARGET_REPO") };
}

/** Values that must never reach a log, case file or report. */
export function secretValues(): string[] {
  return ["SONAR_TOKEN", "GITHUB_TOKEN", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GROQ_API_KEY", "OPENROUTER_API_KEY"]
    .map((name) => process.env[name]?.trim())
    .filter((value): value is string => !!value && value.length >= 8);
}

/** One target repo ("district"): its clone, SonarQube project and GitHub repo. */
export interface DistrictConfig {
  /** "BloodLine": used in the Dawn Briefing. */
  name: string;
  sonar: SonarConfig;
  repoPath: string;
  baseBranch: string;
  /** "owner/repo" of the district copy, never the original. */
  githubRepo: string;
  githubToken: string;
}

interface DistrictFileEntry {
  name?: unknown;
  sonarProjectKey?: unknown;
  sonarOrg?: unknown;
  repoPath?: unknown;
  baseBranch?: unknown;
  githubRepo?: unknown;
  /** Name of the environment variable holding this district's GitHub token (default GITHUB_TOKEN). */
  githubTokenEnv?: unknown;
}

/**
 * The districts to patrol, in priority order. A later district is worked only when every earlier one
 * has nothing left to fix. Read from `districts.json` (or GARGOYLE_DISTRICTS); without that file, the
 * single target from the environment.
 */
export function loadDistricts(file = process.env.GARGOYLE_DISTRICTS?.trim() || "districts.json", readFile = readTextIfExists): DistrictConfig[] {
  const text = readFile(path.resolve(file));
  if (text === undefined) {
    const patrol = loadPatrolConfig();
    return [
      {
        name: process.env.DISTRICT_NAME?.trim() || patrol.sonar.projectKey,
        sonar: patrol.sonar,
        repoPath: patrol.targetRepoPath,
        baseBranch: patrol.baseBranch,
        githubRepo: required("GITHUB_TARGET_REPO"),
        githubToken: required("GITHUB_TOKEN"),
      },
    ];
  }

  let entries: DistrictFileEntry[];
  try {
    entries = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`${file} is not valid JSON: ${(error as Error).message}`);
  }
  if (!Array.isArray(entries) || entries.length === 0) throw new ConfigError(`${file} must be a non-empty JSON array of districts.`);

  const baseUrl = (process.env.SONAR_BASE_URL?.trim() || "https://sonarcloud.io").replace(/\/+$/, "");
  const districts = entries.map((entry, index): DistrictConfig => {
    const field = (key: keyof DistrictFileEntry, fallback?: string): string => {
      const value = typeof entry[key] === "string" ? (entry[key] as string).trim() : "";
      if (value) return value;
      if (fallback !== undefined) return fallback;
      throw new ConfigError(`${file}: district ${index + 1} is missing "${key}".`);
    };
    const tokenEnv = field("githubTokenEnv", "GITHUB_TOKEN");
    return {
      name: field("name"),
      sonar: { baseUrl, token: required("SONAR_TOKEN"), organization: field("sonarOrg", process.env.SONAR_ORG?.trim() || ""), projectKey: field("sonarProjectKey") },
      repoPath: path.resolve(field("repoPath")),
      baseBranch: field("baseBranch", "main"),
      githubRepo: field("githubRepo"),
      githubToken: required(tokenEnv),
    };
  });

  for (const district of districts) {
    if (!district.sonar.organization) throw new ConfigError(`District ${district.name} has no "sonarOrg" and SONAR_ORG is not set.`);
  }
  const keys = districts.map((d) => d.sonar.projectKey);
  if (new Set(keys).size !== keys.length) throw new ConfigError(`${file}: two districts share a SonarQube project key.`);
  const paths = districts.map((d) => d.repoPath.toLowerCase());
  if (new Set(paths).size !== paths.length) throw new ConfigError(`${file}: two districts share a repo clone.`);
  return districts;
}

function readTextIfExists(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
