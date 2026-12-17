import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

export interface PatrolEvent {
  agent: string;
  step: string;
  result: string;
  caseId?: string;
  [key: string]: unknown;
}

function localDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * The patrol log: one JSON line per event in `runs/patrol-<date>.log`, echoed to the terminal.
 * The file is named after the night the patrol started, so a run past midnight stays in one file.
 * Writes are synchronous so a crash never loses the line that explains it.
 */
export class PatrolLog {
  readonly file: string;
  /** When the last line was written: the patrol writes a heartbeat when this gets old. */
  lastWriteAt = Date.now();

  constructor(
    runsDir: string,
    private readonly secrets: readonly string[] = [],
    startedAt = new Date(),
    private readonly echo = true,
  ) {
    mkdirSync(runsDir, { recursive: true });
    this.file = path.join(runsDir, `patrol-${localDate(startedAt)}.log`);
  }

  write(event: PatrolEvent): void {
    const line = this.redact(JSON.stringify({ ts: new Date().toISOString(), ...event }));
    appendFileSync(this.file, line + "\n", "utf8");
    this.lastWriteAt = Date.now();
    if (this.echo) {
      const { agent, step, result, caseId } = event;
      console.log(this.redact(`${new Date().toLocaleTimeString()}  ${agent.padEnd(9)} ${step}${caseId ? ` ${caseId}` : ""}: ${result}`));
    }
  }

  private redact(text: string): string {
    let out = text;
    for (const secret of this.secrets) out = out.split(secret).join("[redacted]");
    return out;
  }
}
