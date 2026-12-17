import "dotenv/config";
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
