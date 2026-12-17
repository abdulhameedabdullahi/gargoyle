import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { ConfigError, loadDistricts } from "../src/config.js";

const env = { SONAR_TOKEN: "sonar-token-1234", SONAR_ORG: "night-shift", GITHUB_TOKEN: "gh-token-bloodline", GITHUB_TOKEN_MEDICINELINK: "gh-token-medicine" };
function withEnv<T>(vars: Record<string, string>, run: () => T): T {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return run();
  } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
}
const file = (entries: unknown) => () => JSON.stringify(entries);

const bloodline = { name: "BloodLine", sonarProjectKey: "night-shift_bloodline-district", repoPath: "../bloodline-district", githubRepo: "me/bloodline-district" };
const medicinelink = { name: "MedicineLink", sonarProjectKey: "night-shift_medicinelink-district", repoPath: "../medicinelink-district", githubRepo: "me/medicinelink-district", githubTokenEnv: "GITHUB_TOKEN_MEDICINELINK", baseBranch: "master" };

test("districts.json lists the targets in priority order, each with its own repo and token", () => {
  const districts = withEnv(env, () => loadDistricts("districts.json", file([bloodline, medicinelink])));
  assert.deepEqual(districts.map((d) => d.name), ["BloodLine", "MedicineLink"]);
  const [b, m] = districts;
  assert.equal(b!.githubToken, "gh-token-bloodline");
  assert.equal(b!.baseBranch, "main");
  assert.equal(b!.sonar.organization, "night-shift");
  assert.equal(m!.githubToken, "gh-token-medicine");
  assert.equal(m!.baseBranch, "master");
  assert.equal(m!.repoPath, path.resolve("../medicinelink-district"));
  assert.equal(m!.sonar.projectKey, "night-shift_medicinelink-district");
});

test("districts.json is refused when a district is incomplete, duplicated, or its token is missing", () => {
  withEnv(env, () => {
    assert.throws(() => loadDistricts("districts.json", file([{ ...medicinelink, githubRepo: "" }])), (e) => e instanceof ConfigError && /missing "githubRepo"/.test(e.message));
    assert.throws(() => loadDistricts("districts.json", file([bloodline, { ...medicinelink, sonarProjectKey: bloodline.sonarProjectKey }])), /share a SonarQube project key/);
    assert.throws(() => loadDistricts("districts.json", file([bloodline, { ...medicinelink, repoPath: bloodline.repoPath }])), /share a repo clone/);
    assert.throws(() => loadDistricts("districts.json", file([{ ...medicinelink, githubTokenEnv: "NO_SUCH_TOKEN" }])), /NO_SUCH_TOKEN/);
    assert.throws(() => loadDistricts("districts.json", file([])), /non-empty/);
    assert.throws(() => loadDistricts("districts.json", () => "{oops"), /not valid JSON/);
  });
});

test("without districts.json, the single target from .env is the only district", () => {
  const districts = withEnv(
    { ...env, SONAR_TARGET_PROJECT_KEY: "night-shift_bloodline-district", TARGET_REPO_PATH: "../bloodline-district", GITHUB_TARGET_REPO: "me/bloodline-district", DISTRICT_NAME: "BloodLine" },
    () => loadDistricts("districts.json", () => undefined),
  );
  assert.equal(districts.length, 1);
  assert.equal(districts[0]!.name, "BloodLine");
  assert.equal(districts[0]!.githubRepo, "me/bloodline-district");
});
