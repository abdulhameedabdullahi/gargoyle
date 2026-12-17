import { execFile } from "node:child_process";
import { findNpmCli } from "./npm-audit.js";

export interface NpmRun {
  code: number;
  /** The last part of stdout and stderr together. */
  tail: string;
  timedOut: boolean;
}

/** Run npm through Node, never through a shell, in the given directory. */
export function runNpm(args: string[], cwd: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<NpmRun> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_/i.test(name)));
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [findNpmCli(), ...args],
      { cwd, env, maxBuffer: 64 * 1024 * 1024, timeout: options.timeoutMs ?? 15 * 60_000, windowsHide: true, signal: options.signal },
      (error, stdout, stderr) => {
        const timedOut = Boolean(error && (error as { killed?: boolean }).killed);
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ code, tail: `${stdout}\n${stderr}`.trim().slice(-2000), timedOut });
      },
    );
  });
}
