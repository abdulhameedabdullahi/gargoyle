// Proof of concept (milestone Dec 17): print the target's security findings and quality gate.
import { ConfigError, loadSonarConfig } from "./config.js";
import { fileOf, SonarClient } from "./sonar.js";

function issueSeverity(issue: { severity?: string; impacts?: { softwareQuality: string; severity: string }[] }) {
  return issue.impacts?.find((impact) => impact.softwareQuality === "SECURITY")?.severity ?? issue.severity ?? "?";
}

async function main() {
  const config = loadSonarConfig();
  const sonar = new SonarClient(config);

  console.log(`Gargoyle PoC: patrolling ${config.projectKey} (${config.organization})\n`);

  const [{ issues, filter }, hotspots, gate] = await Promise.all([
    sonar.securityIssues(),
    sonar.hotspotsToReview(),
    sonar.qualityGate(),
  ]);

  console.log(`Security issues (${issues.length}, filter ${filter}):`);
  for (const issue of issues) {
    const where = `${fileOf(issue.component)}${issue.line ? `:${issue.line}` : ""}`;
    console.log(`  [${issueSeverity(issue)}] ${issue.rule}  ${where}\n      ${issue.message}`);
  }

  console.log(`\nSecurity hotspots to review (${hotspots.length}):`);
  for (const hotspot of hotspots) {
    const where = `${fileOf(hotspot.component)}${hotspot.line ? `:${hotspot.line}` : ""}`;
    console.log(`  [${hotspot.vulnerabilityProbability}] ${hotspot.securityCategory}  ${where}\n      ${hotspot.message}`);
  }

  console.log(`\nQuality gate on main: ${gate.status}`);
  for (const condition of gate.conditions) {
    const threshold = condition.errorThreshold ? ` (${condition.comparator} ${condition.errorThreshold})` : "";
    console.log(`  ${condition.status.padEnd(5)} ${condition.metricKey} = ${condition.actualValue ?? "n/a"}${threshold}`);
  }
}

main().catch((error) => {
  console.error(error instanceof ConfigError ? error.message : error);
  process.exitCode = 1;
});
