// A stand-in for `tirion --prompt` in tests. FAKE_TIRION_MODE picks its behaviour:
// fix (edit the file named in the prompt), wide (also edit another file), none, fail.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const value = (flag) => args[args.indexOf(flag) + 1];
const repo = value("-C");
const prompt = value("--prompt");
const calls = process.env.FAKE_TIRION_CALLS;
if (calls) appendFileSync(calls, JSON.stringify({ sessionId: value("--session-id"), model: args.includes("--build-base-model") ? value("--build-base-model") : null, prompt }) + "\n");

const file = /File: ([^\s,]+)/.exec(prompt)?.[1];
const mode = process.env.FAKE_TIRION_MODE ?? "fix";
// FAKE_TIRION_NO_QUOTA lists models that are out of quota: they fail as Google's free tier does.
const model = args.includes("--build-base-model") ? value("--build-base-model") : "default";
if ((process.env.FAKE_TIRION_NO_QUOTA ?? "").split(",").includes(model)) {
  const error = "provider request failed: Google rejected request (RESOURCE_EXHAUSTED): You exceeded your current quota";
  writeFileSync(value("--result-file"), JSON.stringify({ schema_version: 1, exit_code: 1, outcome: { status: "failed" }, error }));
  writeFileSync(path.join(repo, file), "partial edit before the quota error");
  console.error(`error: ${error}`);
  process.exit(1);
}
if (mode === "fail") {
  console.error("internal error");
  process.exit(2);
}
if (mode === "fix" || mode === "wide") {
  const target = path.join(repo, file);
  const before = readFileSync(target, "utf8");
  const after = before.includes("'hunter2hunter2'")
    ? before.replace("'hunter2hunter2'", "process.env.TWILIO_TOKEN")
    : before + "// follow-up for the quality gate\n"; // a second attempt builds on the first
  writeFileSync(target, after);
  console.log(`Moved the token in ${file} to an environment variable.`);
}
if (mode === "wide") writeFileSync(path.join(repo, "src", "other.ts"), "export const touched = true;\n");
