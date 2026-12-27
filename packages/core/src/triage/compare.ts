// The second look at a DUPLICATE verdict: the comparison contract and the gate. Pure code, no I/O.
// The gate decides, not the model: DUPLICATE survives only with proof that the cited item was read.
import { z } from 'zod';
import { extractJsonObject, type TriageOutput } from './contract.ts';
import { cleanBody } from './input.ts';

/** Exactly what read_candidate returns. State, labels, comments and merge status would leak the answer. */
export interface CandidateText {
  number: number;
  title: string;
  body: string;
}

export const compareOutputSchema = z.object({
  candidate_quote: z.string(),
  key_difference: z.string(),
  same_problem: z.boolean(),
  confidence: z.number().min(0).max(1),
});
/** Revision 1 (v2b): one more question, asked before the verdict. Key order is the order the model writes in. */
export const compareNeedsWorkSchema = z.object({
  candidate_quote: z.string(),
  key_difference: z.string(),
  still_needs_own_work: z.boolean(),
  same_problem: z.boolean(),
  confidence: z.number().min(0).max(1),
});
export type CompareOutput = z.infer<typeof compareOutputSchema> & { still_needs_own_work?: boolean };
export type CompareFormat = 'compare' | 'compare-needs-work';
export const compareSchema = (f: CompareFormat) => (f === 'compare' ? compareOutputSchema : compareNeedsWorkSchema);

/** Per body. Two bodies + prompt + answer must fit Ollama's 4096-token context on the build laptop. */
export const COMPARE_BODY_LIMIT = 4000;
/** Ollama's context here is 4096 and it drops the overflow silently; a call this close to it may not have seen everything. */
export const CONTEXT_NEAR_FULL = 3900;
export const MIN_QUOTE_CHARS = 20;
export const MAX_READS = 2;

export type GateReason =
  | 'verified'
  | 'candidate-not-read'
  | 'comparison-unreadable'
  | 'different-problem'
  | 'quote-too-short'
  | 'quote-from-title'
  | 'quote-not-found';

export interface CompareSide {
  title: string;
  body: string;
  truncated: boolean;
}

export function compareSide(title: string, body: string): CompareSide {
  const full = cleanBody(body, Number.POSITIVE_INFINITY);
  return { title, body: cleanBody(body, COMPARE_BODY_LIMIT), truncated: full.length > COMPARE_BODY_LIMIT };
}

export function renderCompareMessage(item: CompareSide, candidate: CompareSide): string {
  const side = (s: CompareSide) => ({ title: s.title, body: s.body });
  return `Compare these two items. Input:\n${JSON.stringify({ NEW: side(item), CANDIDATE: side(candidate) }, null, 1)}`;
}

export function parseCompareOutput(text: string | null | undefined, format: CompareFormat = 'compare'): CompareOutput | null {
  const json = text ? extractJsonObject(text) : null;
  if (!json) return null;
  try {
    const r = compareSchema(format).safeParse(JSON.parse(json));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

/** Offered candidates the verdict cites, in the order it cites them (reason first, then evidence, then draft). */
export function citedCandidates(o: TriageOutput, offered: number[]): number[] {
  const text = `${o.reason} ${o.evidence.join(' ')} ${o.draft_reply ?? ''}`;
  const cited = [...text.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
  return [...new Set(cited)].filter((n) => offered.includes(n));
}

/**
 * The two answers disagree: "needs its own work" and "same problem" cannot both be true, nor both false.
 * Recorded for the traces and the report; the gate does not look at it.
 */
export function contradicts(cmp: CompareOutput | null): boolean {
  return cmp?.still_needs_own_work !== undefined && cmp.still_needs_own_work === cmp.same_problem;
}

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

/** The quoted text is in both bodies: template boilerplate, or the same report posted twice. Recorded, not gated on. */
export function quoteInBoth(item: CompareSide, candidate: CompareSide, cmp: CompareOutput): boolean {
  const quote = squash(cmp.candidate_quote);
  return quote.length >= MIN_QUOTE_CHARS && squash(item.body).includes(quote) && squash(candidate.body).includes(quote);
}

/**
 * `candidate` is the text the model was shown, or null if the item was never read. The quote must come from the
 * BODY: the title was already in the first prompt, so quoting it proves nothing.
 */
export function gateDuplicate(candidate: CompareSide | null, cmp: CompareOutput | null, needsWorkDecides = false): GateReason {
  if (!candidate) return 'candidate-not-read';
  if (!cmp) return 'comparison-unreadable';
  // v2b only: "would still need its own work" meant not a duplicate. It rejected every real duplicate, so v2c asks
  // the question (it improves the verdict that follows) but lets same_problem decide.
  if (!cmp.same_problem || (needsWorkDecides && cmp.still_needs_own_work)) return 'different-problem';
  const quote = squash(cmp.candidate_quote);
  if (quote.length < MIN_QUOTE_CHARS) return 'quote-too-short';
  if (squash(candidate.body).includes(quote)) return 'verified';
  return squash(candidate.title).includes(quote) ? 'quote-from-title' : 'quote-not-found';
}
