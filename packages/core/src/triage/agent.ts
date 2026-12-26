// The triage agent: one Mastra Agent per model in the fallback chain, temperature 0, JSON contract.
// A model that errors or times out hands over to the next one; a model that answers with something
// unreadable does NOT (that is a classification result: NEEDS_HUMAN, parse_ok = false).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Agent } from '@mastra/core/agent';
import { needsHuman, parseTriageOutput, triageOutputSchema, type TriageOutput } from './contract.ts';
import { compareNeedsWorkSchema, compareOutputSchema, type CompareFormat } from './compare.ts';
import { renderUserMessage, type TriageInput } from './input.ts';
import { modelChain, type ModelSpec } from './models.ts';
import type { DupCheck } from './verify.ts';
import { traceChat } from '../telemetry.ts';

export interface GenerateResult {
  text: string;
  tokensIn: number | null;
  tokensOut: number | null;
}

/** Which JSON contract the answer is constrained to. */
export type AnswerFormat = 'triage' | CompareFormat;

/** Injectable for tests: (model, system prompt, user message, abort signal, format) -> raw model text + usage. */
export type GenerateFn = (model: ModelSpec, system: string, user: string, signal: AbortSignal, format?: AnswerFormat) => Promise<GenerateResult>;

export interface TriageRun {
  output: TriageOutput;
  parseOk: boolean;
  note?: string;
  rawOutput: string | null;
  modelPath: string; // model that answered, or "none"
  tokensIn: number | null;
  tokensOut: number | null;
  latencyMs: number;
  /** Models that failed before one answered, with the error, for the fallback-share line in the post. */
  failures: { path: string; error: string }[];
  /** v2 only: set when the first verdict was DUPLICATE. Tokens and latency above include the second look. */
  dupCheck?: DupCheck;
}

const PROMPTS_DIR = join(import.meta.dirname, '..', '..', 'prompts');

/**
 * Versions that are a flow, not a single prompt. v2 = the unchanged v1 prompt, then a comparison prompt, so one v2
 * run contains the v1 verdict for the same item.
 */
interface PromptFlow {
  first: string;
  compare: string | null;
  /** The answer to "would it still need its own work?" can reject on its own (v2b). */
  needsWorkDecides?: boolean;
}
const FLOWS: Record<string, PromptFlow> = {
  v2: { first: 'v1', compare: 'v2-compare' },
  v2b: { first: 'v1', compare: 'v2b-compare', needsWorkDecides: true },
  // Revision 2, FROZEN 2026-12-26 before Set B: v2b's prompt, but same_problem alone decides.
  v2c: { first: 'v1', compare: 'v2b-compare' },
};

export function promptFlow(version: string): PromptFlow {
  return FLOWS[version] ?? { first: version, compare: null };
}

export function loadPrompt(version: string): string {
  if (!/^v\d+[a-z]?(-compare)?$/.test(version)) throw new Error(`bad prompt version "${version}"`);
  return readFileSync(join(PROMPTS_DIR, `triage.${version}.md`), 'utf8');
}

// Sentinel so Mastra never throws on a schema miss; we always re-parse the raw text ourselves.
const FALLBACK_SENTINEL: TriageOutput = { bucket: 'NEEDS_HUMAN', confidence: 0, reason: '__mastra_fallback__', evidence: [], draft_reply: null };
const COMPARE_SENTINEL = { candidate_quote: '', key_difference: '__mastra_fallback__', same_problem: false, confidence: 0 };

const agents = new Map<string, Agent>();

export const mastraGenerate: GenerateFn = async (model, system, user, signal, format = 'triage') => {
  const key = `${model.path}\u0000${system}`;
  let agent = agents.get(key);
  if (!agent) {
    agent = new Agent({
      id: `nightshift-triage-${model.path.replace(/[^a-z0-9]+/gi, '-')}`,
      name: 'Nightshift triage',
      instructions: system,
      model: { id: model.id, url: model.url, apiKey: model.apiKey },
    });
    agents.set(key, agent);
  }
  const common = { modelSettings: { temperature: 0 }, abortSignal: signal };
  const res =
    format === 'compare'
      ? await agent.generate(user, { ...common, structuredOutput: { schema: compareOutputSchema, errorStrategy: 'fallback', fallbackValue: COMPARE_SENTINEL } })
      : format === 'compare-needs-work'
      ? await agent.generate(user, { ...common, structuredOutput: { schema: compareNeedsWorkSchema, errorStrategy: 'fallback', fallbackValue: { ...COMPARE_SENTINEL, still_needs_own_work: true } } })
      : await agent.generate(user, { ...common, structuredOutput: { schema: triageOutputSchema, errorStrategy: 'fallback', fallbackValue: FALLBACK_SENTINEL } });
  // Mastra 1.79 does not throw on abort: it resolves with text '' and finishReason 'aborted'. Without this
  // check a hung model looks like a parse failure and the next model in the chain is never tried.
  if (signal.aborted || res.finishReason === 'aborted') throw new ModelTimeoutError(model.path);
  return {
    text: res.text ?? '',
    tokensIn: res.usage?.inputTokens ?? null,
    tokensOut: res.usage?.outputTokens ?? null,
  };
};

export class ModelTimeoutError extends Error {
  constructor(path: string) {
    super(`${path} timed out`);
    this.name = 'ModelTimeoutError';
  }
}

/**
 * Per-run circuit breaker. After `threshold` consecutive failures a model is skipped for the rest of the run,
 * so a wedged Ollama costs a few timeouts, not 240s on every remaining item.
 */
export class ModelHealth {
  private consecutive = new Map<string, number>();
  private lastFailure = new Map<string, number>();
  /**
   * After `threshold` consecutive failures a model is skipped; after `retryAfterMs` it gets one more try
   * (half-open), so an Ollama restart costs minutes, not the rest of the night.
   */
  constructor(
    private threshold = 3,
    private retryAfterMs = 5 * 60_000,
    private now: () => number = Date.now,
  ) {}
  isOpen(path: string): boolean {
    if ((this.consecutive.get(path) ?? 0) < this.threshold) return false;
    return this.now() - (this.lastFailure.get(path) ?? 0) < this.retryAfterMs;
  }
  failed(path: string): void {
    this.consecutive.set(path, (this.consecutive.get(path) ?? 0) + 1);
    this.lastFailure.set(path, this.now());
  }
  succeeded(path: string): void {
    this.consecutive.set(path, 0);
  }
}

/** Thrown when no model in the chain answered: an outage, not a classification. The item stays pending. */
export class ModelsUnavailableError extends Error {
  constructor(public failures: { path: string; error: string }[]) {
    super(`no model answered: ${failures.map((f) => `${f.path}: ${f.error}`).join('; ').slice(0, 500)}`);
    this.name = 'ModelsUnavailableError';
  }
}

export interface TriageOptions {
  promptVersion: string;
  models?: ModelSpec[];
  generate?: GenerateFn;
  /** Per-model timeout (default 480s). The 4B model on the build laptop takes ~50-130s per item. */
  timeoutMs?: number;
  /** Called before every model call. The nightly activity heartbeats here: a v2 item can take several calls. */
  onModelCall?: () => void;
  /** Shared across a run so repeated failures trip the breaker. */
  health?: ModelHealth;
}

export interface ChainAnswer {
  /** null when every model failed. */
  result: GenerateResult | null;
  modelPath: string;
  failures: TriageRun['failures'];
}

/** One question to the fallback chain: the first model that answers wins. */
export async function askChain(system: string, user: string, format: AnswerFormat, opts: TriageOptions): Promise<ChainAnswer> {
  const models = opts.models ?? modelChain();
  const generate = opts.generate ?? mastraGenerate;
  // 480s: a warm item takes ~50-130s on the laptop GPU, but under memory pressure a healthy model can take
  // several minutes; that is slow, not failed.
  const timeoutMs = opts.timeoutMs ?? 480_000;
  const failures: TriageRun['failures'] = [];

  for (const model of models) {
    if (opts.health?.isOpen(model.path)) {
      failures.push({ path: model.path, error: 'skipped: circuit open after repeated failures this run' });
      continue;
    }
    opts.onModelCall?.();
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const result = await traceChat(
        model,
        { system, user },
        async () => {
          const r = await generate(model, system, user, signal, format);
          if (signal.aborted) throw new ModelTimeoutError(model.path);
          return r;
        },
        (r) => ({ tokensIn: r.tokensIn, tokensOut: r.tokensOut, text: r.text }),
      );
      opts.health?.succeeded(model.path);
      return { result, modelPath: model.path, failures };
    } catch (err) {
      opts.health?.failed(model.path);
      failures.push({ path: model.path, error: (err as Error).message.slice(0, 500) });
    }
  }
  return { result: null, modelPath: 'none', failures };
}

/** The first verdict. For v2 this is the v1 prompt, unchanged; verifyDuplicate takes the second look. */
export async function triageItem(input: TriageInput, opts: TriageOptions): Promise<TriageRun> {
  const system = loadPrompt(promptFlow(opts.promptVersion).first);
  const started = Date.now();
  const { result: res, modelPath, failures } = await askChain(system, renderUserMessage(input), 'triage', opts);
  if (!res) {
    return {
      output: needsHuman(`no model answered (${failures.map((f) => f.path).join(', ') || 'none configured'})`),
      parseOk: false,
      rawOutput: null,
      modelPath,
      tokensIn: null,
      tokensOut: null,
      latencyMs: Date.now() - started,
      failures,
    };
  }
  const parsed = parseTriageOutput(res.text, {
    duplicateNumbers: input.top_duplicates.map((d) => d.number),
    changedLines: input.additions === null ? null : input.additions + (input.deletions ?? 0),
    author: input.author,
    title: input.title,
    type: input.type,
  });
  return {
    ...parsed,
    rawOutput: res.text,
    modelPath,
    tokensIn: res.tokensIn,
    tokensOut: res.tokensOut,
    latencyMs: Date.now() - started,
    failures,
  };
}
