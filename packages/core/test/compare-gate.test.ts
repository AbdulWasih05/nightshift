import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GitHub } from '../src/github/client.ts';
import { loadPrompt, ModelsUnavailableError, promptFlow, type GenerateFn } from '../src/triage/agent.ts';
import { allowedAttribute } from '../src/telemetry.ts';
import { citedCandidates, contradicts, COMPARE_BODY_LIMIT, compareSide, gateDuplicate, parseCompareOutput, renderCompareMessage, type CompareOutput } from '../src/triage/compare.ts';
import type { TriageOutput } from '../src/triage/contract.ts';
import { outcomeAttributes, runItemFlow } from '../src/triage/flow.ts';
import type { ItemRow } from '../src/triage/input.ts';
import type { ModelSpec } from '../src/triage/models.ts';
import { githubCandidateReader, type ReadCandidateFn } from '../src/triage/read-candidate.ts';
import type { HybridCandidate } from '../src/duplicates.ts';

const BODY = 'Calling run.cancel() on a finished run\n  overwrites its   status with canceled.';
const candidate = compareSide('Cancel overwrites the status of finished workflow runs', BODY);
const cmp = (o: Partial<CompareOutput> = {}): CompareOutput => ({
  candidate_quote: 'overwrites its status with canceled', key_difference: 'none', same_problem: true, confidence: 0.9, ...o,
});

describe('gateDuplicate', () => {
  it('accepts a verbatim body quote, ignoring whitespace differences', () => {
    expect(gateDuplicate(candidate, cmp())).toBe('verified');
  });
  it('rejects a claim whose candidate was never read, whatever the model says', () => {
    expect(gateDuplicate(null, cmp())).toBe('candidate-not-read');
  });
  it('rejects an invented quote', () => {
    expect(gateDuplicate(candidate, cmp({ candidate_quote: 'the scheduler drops timers after a restart' }))).toBe('quote-not-found');
  });
  it('rejects a short quote even when it is in the text, and padding does not help', () => {
    expect(gateDuplicate(candidate, cmp({ candidate_quote: 'canceled.' }))).toBe('quote-too-short');
    expect(gateDuplicate(candidate, cmp({ candidate_quote: `canceled.${' '.repeat(30)}` }))).toBe('quote-too-short');
  });
  it('rejects a quote taken from the title, which the model had seen before reading', () => {
    expect(gateDuplicate(candidate, cmp({ candidate_quote: 'Cancel overwrites the status of finished' }))).toBe('quote-from-title');
  });
  it('rejects when the model says it is a different problem, and when its answer is unreadable', () => {
    expect(gateDuplicate(candidate, cmp({ same_problem: false }))).toBe('different-problem');
    expect(gateDuplicate(candidate, null)).toBe('comparison-unreadable');
  });
});

describe('revision 1 (v2b)', () => {
  const b = (o: object) => JSON.stringify({ ...cmp(), still_needs_own_work: false, ...o });
  it('"still needs its own work" overrides same_problem in v2b, and only there', () => {
    const yes = parseCompareOutput(b({ still_needs_own_work: true }), 'compare-needs-work');
    expect(gateDuplicate(candidate, yes, promptFlow('v2b').needsWorkDecides)).toBe('different-problem');
    expect(gateDuplicate(candidate, yes, promptFlow('v2c').needsWorkDecides)).toBe('verified');
    expect(promptFlow('v2c').compare).toBe(promptFlow('v2b').compare);
    expect(gateDuplicate(candidate, parseCompareOutput(b({}), 'compare-needs-work'))).toBe('verified');
  });
  it('an answer that skips the question is unreadable, and the frozen v2 contract is unchanged', () => {
    expect(parseCompareOutput(JSON.stringify(cmp()), 'compare-needs-work')).toBeNull();
    expect(parseCompareOutput(JSON.stringify(cmp()))).toEqual(cmp());
    expect(loadPrompt('v2b-compare')).toContain('still_needs_own_work');
  });
});

describe('comparison contract', () => {
  it('parses fenced JSON; a missing or non-boolean same_problem is unreadable, never true', () => {
    expect(parseCompareOutput('```json\n' + JSON.stringify(cmp()) + '\n```')).toEqual(cmp());
    expect(parseCompareOutput(JSON.stringify({ ...cmp(), same_problem: 'yes' }))).toBeNull();
    expect(parseCompareOutput('they look the same')).toBeNull();
  });
  it('cuts long bodies and records it', () => {
    const long = compareSide('t', 'x'.repeat(COMPARE_BODY_LIMIT + 1));
    expect(long.truncated).toBe(true);
    expect(long.body).toContain('[truncated]');
    expect(compareSide('t', 'x'.repeat(COMPARE_BODY_LIMIT)).truncated).toBe(false);
  });
  it('only offered candidates count as cited, in citation order', () => {
    const o = { reason: 'Same as #7 and #5, unlike #99', evidence: ['dup #5'], draft_reply: null } as unknown as TriageOutput;
    expect(citedCandidates(o, [5, 6, 7])).toEqual([7, 5]);
  });
});

describe('read_candidate', () => {
  it('returns number, title and body only: nothing that reveals how the item ended', async () => {
    const get = vi.fn(async () => ({
      data: {
        number: 5, title: 'T', body: 'B', state: 'closed', state_reason: 'duplicate', labels: [{ name: 'duplicate' }],
        comments: 3, closed_at: '2026-10-26T00:00:00Z', closed_by: { login: 'm' }, pull_request: { merged_at: '2026-10-26T00:00:00Z' },
      },
    }));
    const out = await githubCandidateReader({ issues: { get } } as unknown as GitHub)('o/r', 5);
    expect(out).toEqual({ number: 5, title: 'T', body: 'B' });
    const shown = renderCompareMessage(candidate, compareSide(out.title, out.body));
    expect(shown).not.toMatch(/closed|merged|labels|comments|state/);
  });
});

describe('v2 flow', () => {
  const models: ModelSpec[] = [{ path: 'gemma3:4b', id: 'ollama/x', url: 'http://x/v1', apiKey: 'k' }];
  const item: ItemRow = {
    repo: 'o/r', number: 10, kind: 'issue', title: 'Cancel is lost', body: 'b', author: 'a', author_association: null, author_account_age_days: 1,
    author_prior_merged: 0, additions: null, deletions: null, files_changed: null, has_tests: null, ci_status: null, draft: false, labels: [],
  };
  const dup = (number: number): HybridCandidate => ({ number, title: `t${number}`, similarity: 0.95, why: 'w', source: 'vector', vectorSim: 0.95, keywordRank: null, sharedTerms: [] });
  const search = async () => [dup(5), dup(6), dup(7)];
  const verdict = (o: Partial<TriageOutput> = {}) =>
    JSON.stringify({ bucket: 'DUPLICATE', confidence: 0.95, reason: 'Duplicates #5.', evidence: [], draft_reply: 'Thanks! Duplicate of #5.', ...o });
  const read: ReadCandidateFn = async (_r, number) => ({ number, title: `t${number}`, body: BODY });
  const model = (first: string, ...compares: string[]) => {
    const calls: { system: string; format?: string }[] = [];
    const generate: GenerateFn = async (_m, system, _u, _s, format) => {
      calls.push({ system, format });
      return { text: format === 'triage' ? first : compares.shift()!, tokensIn: 100, tokensOut: 10 };
    };
    return { calls, generate };
  };
  const run = (generate: GenerateFn, readCandidate = read, promptVersion = 'v2') =>
    runItemFlow(item, search, { promptVersion, nightId: null, models, generate, readCandidate });

  it('uses the v1 prompt unchanged for the first call and keeps that verdict', async () => {
    const m = model(verdict(), JSON.stringify(cmp({ same_problem: false, key_difference: 'different trigger' })));
    const { run: r } = await run(m.generate);
    expect(m.calls.map((c) => c.format)).toEqual(['triage', 'compare']);
    expect(m.calls[0]!.system).toBe(loadPrompt('v1'));
    expect(m.calls[1]!.system).toBe(loadPrompt('v2-compare'));
    expect(r.dupCheck!.first.bucket).toBe('DUPLICATE');
    expect(r.output.bucket).toBe('NEEDS_HUMAN');
    expect(r.output.draft_reply).toBeNull();
    expect(r.output.reason).toContain('different trigger');
    expect(r.dupCheck!.gateReason).toBe('different-problem');
    expect([r.tokensIn, r.tokensOut]).toEqual([200, 20]); // both calls are paid for
  });

  it('keeps a verified duplicate and its draft', async () => {
    const { run: r } = await run(model(verdict(), JSON.stringify(cmp())).generate);
    expect(r.output.bucket).toBe('DUPLICATE');
    expect(r.output.draft_reply).toContain('#5');
    expect(r.dupCheck!.verified).toBe(5);
  });

  it('drops a draft that links an item nobody verified', async () => {
    const { run: r } = await run(model(verdict({ draft_reply: 'Duplicate of #5 and #6.' }), JSON.stringify(cmp())).generate);
    expect(r.output.bucket).toBe('DUPLICATE');
    expect(r.output.draft_reply).toBeNull();
  });

  it('v2c records the own-work answer, the verdict and a contradiction as attributes, all allowed', async () => {
    const answer = JSON.stringify({ ...cmp(), still_needs_own_work: true });
    const { run: r } = await run(model(verdict(), answer).generate, read, 'v2c');
    expect(r.output.bucket).toBe('DUPLICATE'); // recorded, not gated on
    const attrs = outcomeAttributes(r, r, 1);
    expect(attrs).toMatchObject({ 'nightshift.own_work': 'yes', 'nightshift.same_problem': 'yes', 'nightshift.contradiction': 'yes' });
    for (const k of Object.keys(attrs)) expect(allowedAttribute(k), k).toBe(true);
    expect(contradicts({ ...cmp({ same_problem: false }), still_needs_own_work: true })).toBe(false);
    expect(contradicts(cmp())).toBe(false); // v2 never asked
  });

  it('reads at most two candidates', async () => {
    const no = JSON.stringify(cmp({ same_problem: false }));
    const readSpy = vi.fn(read);
    const { run: r } = await run(model(verdict({ reason: '#5, #6 and #7' }), no, no, no).generate, readSpy);
    expect(readSpy.mock.calls.map((c) => c[1])).toEqual([5, 6]);
    expect(r.output.bucket).toBe('NEEDS_HUMAN');
  });

  it('a failed read is NEEDS_HUMAN and asks the model nothing', async () => {
    const m = model(verdict());
    const { run: r } = await run(m.generate, async () => { throw new Error('404'); });
    expect(m.calls).toHaveLength(1);
    expect(r.dupCheck!.gateReason).toBe('candidate-not-read');
    expect(r.output.bucket).toBe('NEEDS_HUMAN');
    expect(r.output.reason).toContain('could not be read');
    expect(r.output.reason).not.toContain('after reading');
  });

  it('names the verified item when the first citation is rejected and the second holds', async () => {
    const m = model(verdict({ reason: 'Duplicates #5 and #6.' }), JSON.stringify(cmp({ same_problem: false })), JSON.stringify(cmp()));
    const calls: number[] = [];
    const { run: r } = await runItemFlow(item, search, { promptVersion: 'v2', nightId: null, models, generate: m.generate, readCandidate: read, onModelCall: () => calls.push(1) });
    expect(r.output.bucket).toBe('DUPLICATE');
    expect(r.output.reason).toContain('#6');
    expect(r.output.reason).not.toContain('#5');
    expect(r.output.draft_reply).toBeNull(); // it linked #5
    expect(calls).toHaveLength(3); // one heartbeat per model call
  });

  it('a model outage during the comparison is not a verdict', async () => {
    const generate: GenerateFn = async (_m, _s, _u, _sig, format) => {
      if (format === 'compare') throw new Error('ECONNREFUSED');
      return { text: verdict(), tokensIn: 1, tokensOut: 1 };
    };
    await expect(run(generate)).rejects.toBeInstanceOf(ModelsUnavailableError);
  });

  it('other buckets, and v1, never read anything', async () => {
    const readSpy = vi.fn(read);
    const human = await run(model(verdict({ bucket: 'NEEDS_HUMAN', draft_reply: null })).generate, readSpy);
    const v1 = await run(model(verdict()).generate, readSpy, 'v1');
    expect(readSpy).not.toHaveBeenCalled();
    expect(human.run.dupCheck).toBeUndefined();
    expect(v1.run.output.bucket).toBe('DUPLICATE');
    expect(promptFlow('v1')).toEqual({ first: 'v1', compare: null });
  });
});

afterEach(() => vi.restoreAllMocks());
