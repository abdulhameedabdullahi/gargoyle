import "dotenv/config";

export interface SonarConfig {
  baseUrl: string;
  token: string;
  organization: string;
  projectKey: string;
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
