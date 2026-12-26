// v2: when the first verdict is DUPLICATE, the harness (not the model: Gemma 3 has no native tool calling in
// Ollama) reads the item the model cited, asks the model to compare both texts, and applies the gate in code.
import type { TriageOutput } from './contract.ts';
import { askChain, loadPrompt, promptFlow, ModelsUnavailableError, type TriageOptions, type TriageRun } from './agent.ts';
import {
  citedCandidates, compareSide, CONTEXT_NEAR_FULL, gateDuplicate, MAX_READS, quoteInBoth, parseCompareOutput, renderCompareMessage,
  type CompareFormat, type CompareOutput, type CompareSide, type GateReason,
} from './compare.ts';
import type { TriageInput } from './input.ts';
import type { ReadCandidateFn } from './read-candidate.ts';
import { traceTool } from '../telemetry.ts';

export interface CandidateCheck {
  number: number;
  read: boolean;
  readError?: string;
  /** Either body was cut to COMPARE_BODY_LIMIT, so the model did not see all of it. */
  itemTruncated: boolean;
  candidateTruncated: boolean;
  /** The prompt nearly filled the context window, so Ollama may have dropped part of it. */
  contextNearFull: boolean;
  quoteInBoth: boolean;
  comparison: CompareOutput | null;
  rawComparison: string | null;
  modelPath: string | null;
  tokensIn: number | null;
  tokensOut: number | null;
  latencyMs: number;
  gate: GateReason;
}

/** Stored in triage.dup_check: the untouched first verdict next to what the second look found. */
export interface DupCheck {
  first: TriageOutput;
  /** Cost of the first call alone, so v1 and v2 can be compared from one run. */
  firstCost: { tokensIn: number | null; tokensOut: number | null; latencyMs: number };
  cited: number[];
  checks: CandidateCheck[];
  verified: number | null;
  gateReason: GateReason;
}

const READ_TIMEOUT_MS = 30_000;
const sum = (a: number | null, b: number | null) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));

export async function verifyDuplicate(
  first: TriageRun,
  item: { input: TriageInput; body: string },
  opts: TriageOptions & { readCandidate: ReadCandidateFn; comparePrompt: string },
): Promise<TriageRun> {
  if (first.output.bucket !== 'DUPLICATE') return first;
  const started = Date.now();
  const { input } = item;
  const cited = citedCandidates(first.output, input.top_duplicates.map((d) => d.number));
  const mine = compareSide(input.title, item.body);
  const system = loadPrompt(opts.comparePrompt);
  const format: CompareFormat = opts.comparePrompt === 'v2-compare' ? 'compare' : 'compare-needs-work';
  const checks: CandidateCheck[] = [];
  const failures = [...first.failures];

  for (const number of cited.slice(0, MAX_READS)) {
    const checkStarted = Date.now();
    let theirs: CompareSide | null = null;
    let readError: string | undefined;
    try {
      const args = { repo: input.repo, number };
      const c = await traceTool('read_candidate', args, () => opts.readCandidate(input.repo, number, AbortSignal.timeout(READ_TIMEOUT_MS)));
      theirs = compareSide(c.title, c.body);
    } catch (err) {
      readError = (err as Error).message.slice(0, 300); // unread: the gate rejects the claim
    }

    let comparison: CompareOutput | null = null;
    let answer: Awaited<ReturnType<typeof askChain>> | null = null;
    if (theirs) {
      answer = await askChain(system, renderCompareMessage(mine, theirs), format, opts);
      failures.push(...answer.failures);
      // No model answered: an outage, not a verdict. The item stays pending, as for the first call.
      if (!answer.result) throw new ModelsUnavailableError(answer.failures);
      comparison = parseCompareOutput(answer.result.text, format);
    }
    const gate = gateDuplicate(theirs, comparison, promptFlow(opts.promptVersion).needsWorkDecides);
    checks.push({
      number, read: theirs !== null, ...(readError ? { readError } : {}),
      itemTruncated: mine.truncated, candidateTruncated: theirs?.truncated ?? false,
      contextNearFull: (answer?.result?.tokensIn ?? 0) + (answer?.result?.tokensOut ?? 0) >= CONTEXT_NEAR_FULL,
      quoteInBoth: theirs !== null && comparison !== null && quoteInBoth(mine, theirs, comparison),
      comparison, rawComparison: answer?.result?.text ?? null, modelPath: answer?.modelPath ?? null,
      tokensIn: answer?.result?.tokensIn ?? null, tokensOut: answer?.result?.tokensOut ?? null,
      latencyMs: Date.now() - checkStarted, gate,
    });
    if (gate === 'verified') break;
  }

  const verified = checks.find((c) => c.gate === 'verified')?.number ?? null;
  const gateReason: GateReason = verified !== null ? 'verified' : (checks[0]?.gate ?? 'candidate-not-read');
  const dupCheck: DupCheck = {
    first: first.output,
    firstCost: { tokensIn: first.tokensIn, tokensOut: first.tokensOut, latencyMs: first.latencyMs },
    cited, checks, verified, gateReason,
  };
  return {
    ...first,
    output: verified !== null ? keep(first.output, verified) : reject(first.output, dupCheck),
    note: verified !== null ? first.note : `gate: ${gateReason}`,
    tokensIn: checks.reduce((n, c) => sum(n, c.tokensIn), first.tokensIn),
    tokensOut: checks.reduce((n, c) => sum(n, c.tokensOut), first.tokensOut),
    latencyMs: first.latencyMs + (Date.now() - started),
    failures,
    dupCheck,
  };
}

const linkedNumbers = (text: string) => [...text.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));

/** Reason and draft were written before anything was read. Each survives only if it names nothing but the verified item. */
function keep(o: TriageOutput, verified: number): TriageOutput {
  const onlyVerified = (text: string) => linkedNumbers(text).length > 0 && linkedNumbers(text).every((n) => n === verified);
  return {
    ...o,
    reason: onlyVerified(o.reason) ? o.reason : `Duplicate of #${verified}, confirmed by reading it.`,
    draft_reply: o.draft_reply && onlyVerified(o.draft_reply) ? o.draft_reply : null,
  };
}

function reject(o: TriageOutput, d: DupCheck): TriageOutput {
  const c = d.checks[0];
  const called = `First called a duplicate of ${d.cited.map((n) => `#${n}`).join(', ')}`;
  let why = `could not be verified (${d.gateReason})`;
  if (c && !c.read) why = `#${c.number} could not be read, so the claim is unchecked`;
  else if (c?.gate === 'different-problem') why = `after reading #${c.number} it looks like a different problem: ${c.comparison!.key_difference}`;
  else if (c) why = `reading #${c.number} did not confirm it (${c.gate})`;
  return { ...o, bucket: 'NEEDS_HUMAN', confidence: Math.min(o.confidence, 0.5), reason: `${called}, but ${why}`, draft_reply: null };
}
