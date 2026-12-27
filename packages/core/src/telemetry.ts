// Sentry agent tracing: one invoke_agent span per item, one execute_tool span per tool the harness runs, one
// gen_ai.chat span per model attempt.
// Privacy: Sentry receives metadata only (model, tokens, latency, bucket). Prompts, titles, bodies and
// replies are stripped before send, so contributor data still never leaves the laptop. No-op without SENTRY_DSN.
// One exception, for eval replays of public repos only: see `traceContent`.
import * as Sentry from '@sentry/node';

let enabled = false;
/** Prompts, answers and tool data are sent. Needs BOTH a replay process and NIGHTSHIFT_TRACE_CONTENT=public-replay. */
let traceContent = false;
/** Replays may only ever trace content from these: public repos we read, never the user's own or a private one. */
const PUBLIC_CONTENT_REPOS = new Set(['mastra-ai/mastra', 'temporalio/temporal', 'timescale/timescaledb']);
let contentAllowedForItem = false;

/**
 * Allowlist, not denylist: a span attribute reaches Sentry only if its key matches one of these. Anything an
 * integration adds that could carry contributor text (prompts, structured output, tool args, SQL params, URL
 * queries with logins) is dropped because it is not on the list.
 */
const ALLOWED_ATTR = [
  /^sentry\./,
  /^nightshift\.(repo|item|kind|prompt_version|night_id|bucket|model_path|parse_ok|fallbacks|duplicate_candidates|latency_ms|claimed_duplicate|candidate_read|first_bucket|final_bucket|gate_reason|eval_set|own_work|same_problem|contradiction)$/,
  /^gen_ai\.(operation\.name|provider\.name|request\.model|response\.model|agent\.name|tool\.name|conversation\.id|request\.temperature|response\.finish_reasons)$/,
  /^gen_ai\.usage\.(input_tokens|output_tokens|total_tokens)$/,
  /^(http\.request\.method|http\.response\.status_code|http\.method|http\.status_code|server\.address|server\.port|net\.peer\.name)$/,
  /^(db\.system|db\.system\.name|db\.operation\.name|db\.collection\.name)$/,
  /^(otel\.kind|otel\.status_code|error\.type)$/,
];
const CONTENT_ATTR = /^gen_ai\.(system_instructions|input\.messages|output\.messages|tool\.call\.arguments|tool\.call\.result)$/;

export function allowedAttribute(key: string, content = false): boolean {
  return ALLOWED_ATTR.some((re) => re.test(key)) || (content && CONTENT_ATTR.test(key));
}

/** The nightly worker never passes replay, so an env var left set by mistake cannot make it send content. */
export function contentMode(replay: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  return replay && env.NIGHTSHIFT_TRACE_CONTENT === 'public-replay';
}

/** Mutates `data`, removing every attribute not on the allowlist. */
export function scrubSpanData(data: Record<string, unknown> | undefined, content = false): void {
  if (!data) return;
  for (const k of Object.keys(data)) if (!allowedAttribute(k, content)) delete data[k];
}

export interface TelemetryOptions {
  release?: string;
  environment?: string;
  /** An eval replay, not a night. Required (with the env var) before any content is sent. */
  replay?: boolean;
}

export function initTelemetry(service: string, opts: TelemetryOptions = {}): boolean {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn || enabled) return enabled;
  traceContent = contentMode(opts.replay ?? false);
  Sentry.init({
    dsn,
    // Pinned: with 'static' (settable by env var) beforeSendSpan, our attribute allowlist, would not run.
    traceLifecycle: 'stream',
    release: opts.release,
    environment: opts.environment,
    initialScope: { tags: { service } },
    tracesSampleRate: 1.0,
    // Nothing that can carry contributor text: no AI inputs/outputs, no HTTP bodies (Ollama requests contain
    // the prompt), no DB query data (upserts carry issue bodies), no URL queries (GitHub search has logins),
    // no stack-frame variables.
    dataCollection: {
      genAI: { inputs: false, outputs: false },
      httpBodies: [],
      databaseQueryData: false,
      urlQueryParams: false,
      stackFrameVariables: false,
      userInfo: false,
    },
    // Breadcrumbs collect console lines (logins, error text) and fetch URLs. Drop them all.
    beforeBreadcrumb: () => null,
    // Second fence: allowlist every span attribute. SDK 11 streams spans one by one (traceLifecycle 'stream') and
    // ignores beforeSendTransaction, so this is the only span hook that runs.
    beforeSendSpan(span) {
      scrubSpanData(span.attributes as Record<string, unknown>, traceContent);
      return span;
    },
    // Error events (e.g. Mastra's integration capturing an Ollama ECONNREFUSED): keep the type and stack shape,
    // drop messages, breadcrumbs, request data and extras.
    beforeSend(event) {
      event.breadcrumbs = [];
      delete event.request;
      delete event.extra;
      if (event.message) event.message = '[redacted]';
      for (const ex of event.exception?.values ?? []) ex.value = ex.type ? `${ex.type} (message redacted)` : '[redacted]';
      return event;
    },
  });
  enabled = true;
  return true;
}

export function telemetryEnabled(): boolean {
  return enabled;
}

export async function flushTelemetry(): Promise<void> {
  if (enabled) await Sentry.flush(5000);
}

export function traceTriageItem<T>(attrs: { repo: string; number: number; kind: string; promptVersion: string; nightId: number | null; evalSet?: string }, fn: () => Promise<T>): Promise<T> {
  if (!enabled) return fn();
  contentAllowedForItem = traceContent && PUBLIC_CONTENT_REPOS.has(attrs.repo);
  // One conversation per item and version. The SDK copies the id onto every gen_ai span in this scope.
  return Sentry.withIsolationScope((scope) => {
    scope.setConversationId(`${attrs.repo}#${attrs.number}@${attrs.promptVersion}`);
    return Sentry.startSpan(
      {
        op: 'gen_ai.invoke_agent',
        name: 'invoke_agent nightshift-triage',
        forceTransaction: true,
        attributes: {
          'gen_ai.operation.name': 'invoke_agent',
          'gen_ai.agent.name': 'nightshift-triage',
          'nightshift.repo': attrs.repo,
          'nightshift.item': `${attrs.repo}#${attrs.number}`,
          'nightshift.kind': attrs.kind,
          'nightshift.prompt_version': attrs.promptVersion,
          'nightshift.night_id': attrs.nightId ?? -1,
          ...(attrs.evalSet ? { 'nightshift.eval_set': attrs.evalSet } : {}),
        },
      },
      fn,
    );
  });
}

/**
 * A tool the harness runs for the agent. The model does not call it: Gemma 3 has no native tool calling in Ollama.
 * Arguments and result are attached only in content mode. Errors are marked by class name and rethrown.
 */
export function traceTool<T>(name: string, args: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  if (!enabled) return fn();
  return Sentry.startSpan(
    {
      op: 'gen_ai.execute_tool',
      name: `execute_tool ${name}`,
      attributes: {
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': name,
        'gen_ai.agent.name': 'nightshift-triage',
        ...(contentAllowedForItem ? { 'gen_ai.tool.call.arguments': JSON.stringify(args) } : {}),
      },
    },
    async (span) => {
      try {
        const r = await fn();
        if (contentAllowedForItem) span.setAttribute('gen_ai.tool.call.result', JSON.stringify(r));
        return r;
      } catch (err) {
        const type = (err as Error).name || 'Error';
        span.setAttribute('error.type', type);
        span.setStatus({ code: 2, message: type });
        throw err;
      }
    },
  );
}

export interface ChatOutcome {
  tokensIn: number | null;
  tokensOut: number | null;
  text: string;
}

/** Wraps one model attempt. `provider` is "ollama" for local models, "hosted" for the Render fallback. */
export async function traceChat<T>(
  model: { path: string; id: string },
  prompt: { system: string; user: string },
  fn: () => Promise<T>,
  outcome: (r: T) => ChatOutcome,
): Promise<T> {
  if (!enabled) return fn();
  const provider = model.id.split('/')[0] ?? 'unknown';
  return Sentry.startSpan(
    {
      op: 'gen_ai.chat',
      name: `chat ${model.path}`,
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': provider,
        'gen_ai.request.model': model.path,
        'gen_ai.agent.name': 'nightshift-triage',
        'gen_ai.request.temperature': 0,
        ...(contentAllowedForItem
          ? {
              'gen_ai.system_instructions': JSON.stringify([{ type: 'text', content: prompt.system }]),
              'gen_ai.input.messages': JSON.stringify([{ role: 'user', parts: [{ type: 'text', content: prompt.user }] }]),
            }
          : {}),
      },
    },
    async (span) => {
      try {
        const r = await fn();
        const o = outcome(r);
        span.setAttribute('gen_ai.response.model', model.path);
        if (contentAllowedForItem) {
          span.setAttribute('gen_ai.output.messages', JSON.stringify([{ role: 'assistant', parts: [{ type: 'text', content: o.text }] }]));
        }
        if (o.tokensIn !== null) span.setAttribute('gen_ai.usage.input_tokens', o.tokensIn);
        if (o.tokensOut !== null) span.setAttribute('gen_ai.usage.output_tokens', o.tokensOut);
        if (o.tokensIn !== null && o.tokensOut !== null) span.setAttribute('gen_ai.usage.total_tokens', o.tokensIn + o.tokensOut);
        return r;
      } catch (err) {
        span.setStatus({ code: 2, message: (err as Error).name || 'Error' }); // class name only, never the message
        throw err;
      }
    },
  );
}

/** Tag the item span with the outcome once the bucket is known. */
export function annotateActiveSpan(attrs: Record<string, string | number | boolean>): void {
  if (!enabled) return;
  const span = Sentry.getActiveSpan();
  if (span) for (const [k, v] of Object.entries(attrs)) span.setAttribute(k, v);
}
