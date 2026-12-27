// One item, start to finish, inside one invoke_agent span: search_duplicates, first verdict, and for v2 the
// second look. The nightly batch and the eval replay both run this, so the eval measures the shipped code.
import type { HybridCandidate } from '../duplicates.ts';
import { annotateActiveSpan, traceTool, traceTriageItem } from '../telemetry.ts';
import { promptFlow, triageItem, type TriageOptions, type TriageRun } from './agent.ts';
import { contradicts } from './compare.ts';
import { buildTriageInput, type ItemRow, type TriageInput } from './input.ts';
import type { ReadCandidateFn } from './read-candidate.ts';
import { verifyDuplicate } from './verify.ts';

export interface FlowOptions extends TriageOptions {
  nightId: number | null;
  readCandidate?: ReadCandidateFn;
  /** Eval replays only, e.g. "setA". */
  evalSet?: string;
}

export interface FlowResult {
  input: TriageInput;
  run: TriageRun;
  duplicates: HybridCandidate[];
}

export async function runItemFlow(item: ItemRow, search: () => Promise<HybridCandidate[]>, opts: FlowOptions): Promise<FlowResult> {
  const { compare } = promptFlow(opts.promptVersion);
  const { readCandidate } = opts;
  if (compare && !readCandidate) throw new Error(`${opts.promptVersion} needs a candidate reader`);

  return traceTriageItem(
    { repo: item.repo, number: item.number, kind: item.kind, promptVersion: opts.promptVersion, nightId: opts.nightId, evalSet: opts.evalSet },
    async () => {
      let duplicates: HybridCandidate[] = [];
      try {
        duplicates = await traceTool('search_duplicates', { repo: item.repo, number: item.number }, search);
      } catch (err) {
        console.warn(`[triage] ${item.repo}#${item.number} duplicate search failed: ${(err as Error).message}`);
      }
      const input = buildTriageInput(item, duplicates);
      const first = await triageItem(input, opts);
      const run = compare && readCandidate ? await verifyDuplicate(first, { input, body: item.body }, { ...opts, readCandidate, comparePrompt: compare }) : first;
      annotateActiveSpan(outcomeAttributes(first, run, duplicates.length));
      return { input, run, duplicates };
    },
  );
}

/** Strings for yes/no, so Sentry can filter and alert on them. */
export function outcomeAttributes(first: TriageRun, run: TriageRun, candidates: number): Record<string, string | number | boolean> {
  const checks = run.dupCheck?.checks ?? [];
  // The comparison behind gate_reason: the verified one, else the first.
  const decided = (checks.find((c) => c.gate === 'verified') ?? checks[0])?.comparison;
  const yesNo = (v: boolean | undefined) => (v === undefined ? 'none' : v ? 'yes' : 'no');
  return {
    'nightshift.own_work': yesNo(decided?.still_needs_own_work),
    'nightshift.same_problem': yesNo(decided?.same_problem),
    'nightshift.contradiction': yesNo(checks.length ? checks.some((c) => contradicts(c.comparison)) : undefined),
    'nightshift.bucket': run.output.bucket,
    'nightshift.model_path': run.modelPath,
    'nightshift.parse_ok': run.parseOk,
    'nightshift.fallbacks': run.failures.length,
    'nightshift.duplicate_candidates': candidates,
    'nightshift.latency_ms': run.latencyMs,
    'nightshift.first_bucket': first.output.bucket,
    'nightshift.final_bucket': run.output.bucket,
    // The claim is the FINAL verdict: what the digest would show a maintainer.
    'nightshift.claimed_duplicate': run.output.bucket === 'DUPLICATE' ? 'yes' : 'no',
    'nightshift.candidate_read': run.dupCheck?.checks.some((c) => c.read) ? 'yes' : 'no',
    'nightshift.gate_reason': run.dupCheck?.gateReason ?? 'none',
  };
}
