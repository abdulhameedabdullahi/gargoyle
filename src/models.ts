// Model calls through Omega, with a fallback chain for free-tier quotas.
import { runAgent } from "@future-agi/omega-sdk";

export interface ModelReply {
  text: string;
  model: string;
  tokens: number;
}

/** Ask one question, get one text answer. Injectable so tests never call a real model. */
export type AskModel = (instructions: string, question: string, signal?: AbortSignal) => Promise<ModelReply>;

export class NoModelError extends Error {}

/** `DETECTIVE_MODELS=google:gemini-2.5-flash-lite,groq:llama-3.1-8b-instant` -> the ordered chain. */
export function modelChain(value = process.env.DETECTIVE_MODELS): string[] {
  return (value ?? "")
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean);
}

const RETRYABLE = /\b(429|500|502|503|504)\b|rate.?limit|quota|exhausted|overloaded|timeout|ECONNRESET|fetch failed/i;

export interface ChainOptions {
  models: string[];
  /** Attempts per model before switching to the next. */
  attempts?: number;
  baseDelayMs?: number;
  /** Called when a model fails and the chain moves on, so the patrol log can show every switch. */
  onSwitch?: (from: string, to: string | undefined, error: string) => void;
  run?: (model: string, instructions: string, question: string, signal?: AbortSignal) => Promise<{ text: string; tokens: number }>;
}

async function runWithOmega(model: string, instructions: string, question: string, signal?: AbortSignal) {
  const output = await runAgent(
    { name: "Gargoyle model call", instructions, model, tools: [], memory: false },
    question,
    { maxTurns: 1, ...(signal ? { run: { signal } } : {}) },
  );
  return { text: String(output.content ?? ""), tokens: output.usage?.totalTokens ?? 0 };
}

/** Try each model in order; retry rate limits and outages with backoff before switching. */
export function createModelChain(options: ChainOptions): AskModel {
  const { models, attempts = 2, baseDelayMs = 5_000, onSwitch, run = runWithOmega } = options;
  return async (instructions, question, signal) => {
    if (models.length === 0) throw new NoModelError("No model configured (set DETECTIVE_MODELS).");
    let lastError = "";
    for (const [index, model] of models.entries()) {
      for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
          const { text, tokens } = await run(model, instructions, question, signal);
          return { text, tokens, model };
        } catch (error) {
          if (signal?.aborted) throw error;
          lastError = error instanceof Error ? error.message : String(error);
          if (!RETRYABLE.test(lastError) || attempt === attempts) break;
          await new Promise((resolve) => setTimeout(resolve, baseDelayMs * 2 ** (attempt - 1)));
        }
      }
      onSwitch?.(model, models[index + 1], lastError.slice(0, 300));
    }
    throw new Error(`Every configured model failed. Last error: ${lastError.slice(0, 300)}`);
  };
}
