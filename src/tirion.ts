import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/** A model to fix with: `--build-base-model` and `--build-provider-profile`, each optional. */
export interface TirionRoute {
  model?: string;
  profile?: string;
}

export interface TirionConfig {
  /** Executable to start. The full path avoids Windows PATH and .cmd quirks. */
  command: string;
  /** Arguments put before Gargoyle's own (tests use this to run a fake Tirion through Node). */
  prefixArgs?: string[];
  /** Routes tried in order when one runs out of quota. Empty means Tirion's configured default. */
  routes: TirionRoute[];
  timeoutSeconds: number;
}

export interface TirionRun {
  exitCode: number | null;
  timedOut: boolean;
  /** The provider refused for quota or rate limits: try another route, or wait. */
  quotaExhausted: boolean;
  /** Tirion was killed without writing a result (it can sit silently in a provider rate-limit wait). */
  unresponsive: boolean;
  /** Tirion's own error line, when it reported one. */
  error?: string;
  logFile: string;
  resultFile: string;
}

export function routeName(route: TirionRoute): string {
  return route.model || route.profile ? `${route.model ?? "default model"}${route.profile ? `@${route.profile}` : ""}` : "Tirion's default";
}

/** `TIRION_ROUTES=gemini-flash-latest@google,llama-3.3-70b-versatile@groq` (model@profile, either part optional). */
export function parseRoutes(value: string | undefined): TirionRoute[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const at = entry.lastIndexOf("@");
      const model = (at === -1 ? entry : entry.slice(0, at)).trim();
      const profile = at === -1 ? "" : entry.slice(at + 1).trim();
      return { ...(model ? { model } : {}), ...(profile ? { profile } : {}) };
    });
}

const QUOTA = /RESOURCE_EXHAUSTED|exceeded your current quota|quota exceeded|rate.?limit|\b429\b|too many requests/i;

export function findTirion(): string {
  const fromEnv = process.env.TIRION_PATH?.trim();
  if (fromEnv) return fromEnv;
  const local = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs", "tirion", "tirion.exe") : undefined;
  return local && existsSync(local) ? local : "tirion";
}

export function loadTirionConfig(): TirionConfig {
  const timeout = Number(process.env.TIRION_TIMEOUT_SECONDS);
  return {
    command: findTirion(),
    routes: parseRoutes(process.env.TIRION_ROUTES),
    timeoutSeconds: Number.isFinite(timeout) && timeout > 0 ? timeout : 900,
  };
}

/** Tirion's session ids: letters, digits, '.', '_', '-'; at most 128 characters. */
export function tirionSessionId(caseId: string, attempt: number): string {
  const slug = caseId.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 100);
  return `gargoyle-${slug}-${attempt}`;
}

/**
 * Run one headless Tirion build turn in the target clone. Stdout and stderr go to `logFile`.
 * The session id is fixed per case and attempt, so a rerun after a crash reopens the same session.
 */
export async function runTirion(
  config: TirionConfig,
  input: { repoPath: string; prompt: string; sessionId: string; logFile: string; route?: TirionRoute; signal?: AbortSignal },
): Promise<TirionRun> {
  await mkdir(path.dirname(input.logFile), { recursive: true });
  const resultFile = input.logFile.replace(/\.log$/, "") + ".result.json";
  await rm(resultFile, { force: true });
  const args = [
    ...(config.prefixArgs ?? []),
    "-C", input.repoPath,
    "--mode", "build",
    "--access", "workspace",
    "--no-subagents",
    "--session-id", input.sessionId,
    "--resume-existing",
    "--timeout", String(config.timeoutSeconds),
    "--result-file", resultFile,
    ...(input.route?.model ? ["--build-base-model", input.route.model] : []),
    ...(input.route?.profile ? ["--build-provider-profile", input.route.profile] : []),
    "--prompt", input.prompt,
  ];

  const chunks: Buffer[] = [];
  const header = `$ tirion ${args.slice(config.prefixArgs?.length ?? 0, -1).join(" ")} --prompt <below>\n\n${input.prompt}\n\n--- output ---\n`;

  const { exitCode, timedOut } = await new Promise<{ exitCode: number | null; timedOut: boolean }>((resolve, reject) => {
    const child = spawn(config.command, args, { cwd: input.repoPath, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let timedOut = false;
    // Tirion enforces --timeout itself; this is the backstop if it hangs past it.
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, (config.timeoutSeconds + 120) * 1000);
    const onAbort = () => child.kill();
    input.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode: code, timedOut: timedOut || code === 143 });
    });
  });

  const output = Buffer.concat(chunks).toString("utf8");
  // Append, so every route tried for one attempt stays in one transcript.
  await writeFile(input.logFile, header + output + `\n--- exit ${exitCode}${timedOut ? " (timed out)" : ""} ---\n\n`, { encoding: "utf8", flag: "a" });

  let error: string | undefined;
  let wroteResult = false;
  try {
    const result = JSON.parse(await readFile(resultFile, "utf8"));
    wroteResult = true;
    if (typeof result.error === "string") error = result.error;
  } catch {
    // No result file: Tirion did not start, or was killed. The transcript has the details.
  }
  const quotaExhausted = exitCode !== 0 && QUOTA.test(error ?? output);
  const unresponsive = timedOut && !wroteResult && !input.signal?.aborted;
  return {
    exitCode,
    timedOut,
    quotaExhausted,
    unresponsive,
    ...(error ? { error: error.slice(0, 500) } : {}),
    logFile: input.logFile,
    resultFile,
  };
}
