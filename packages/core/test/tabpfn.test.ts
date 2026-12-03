import { describe, expect, it } from 'vitest';
import { renderDigest, type DigestData } from '../src/digest.ts';
import { auc, bootstrapAccuracyDiff, conventionalPrefix, encode, HORIZON_DAYS, metrics, renderPredictorEval, timeSplit, type FeatureRow, type PredictorEval } from '../src/tabpfn.ts';

const DAY = 86_400_000;
const t0 = Date.UTC(2026, 7, 1);
const row = (i: number, merged: boolean, extra: Partial<FeatureRow> = {}): FeatureRow => ({
  item_id: i, repo: 'o/a', number: i, title: `fix: thing ${i}`, created_at: new Date(t0 + i * DAY), merged_14d: merged,
  is_member: false, author_prs_30d: 0, author_merged_30d: 0, author_closed_unmerged_30d: 0, title_len: 12, body_len: 40, body_head: '',
  ...extra,
});

describe('TabPFN time split', () => {
  const rows = Array.from({ length: 100 }, (_, i) => row(i, i % 2 === 0)).reverse(); // unsorted input

  it('every training row is older than every test row, and the embargo removes the boundary', () => {
    const s = timeSplit(rows, 0.3);
    expect(s.test).toHaveLength(30);
    expect(s.testFrom.getTime()).toBe(t0 + 70 * DAY);
    const newestTrain = Math.max(...s.train.map((r) => r.created_at.getTime()));
    expect(newestTrain).toBeLessThan(s.testFrom.getTime() - HORIZON_DAYS * DAY);
    expect(s.embargoed).toBe(HORIZON_DAYS);
    expect(s.train.length + s.embargoed + s.test.length).toBe(100);
  });

  it('refuses a table too small to evaluate', () => {
    expect(() => timeSplit(rows.slice(0, 5))).toThrow(/not enough/);
  });
});

describe('TabPFN metrics', () => {
  it('AUC is rank-based, ties count half, and is null with one class', () => {
    expect(auc([true, false], [0.9, 0.1])).toBe(1);
    expect(auc([true, false], [0.5, 0.5])).toBe(0.5);
    expect(auc([true, true], [0.9, 0.1])).toBeNull();
  });

  it('scores the model against majority and rule baselines on the same rows', () => {
    const test = [
      row(1, true, { is_member: true }),
      row(2, true),
      row(3, false),
      row(4, false, { author_merged_30d: 2 }),
    ];
    const m = metrics(test, [0.9, 0.6, 0.1, 0.4], true);
    expect(m.accuracy).toBe(1);
    expect(m.majorityAccuracy).toBe(0.5);
    expect(m.ruleAccuracy).toBe(0.5); // member -> merge (right); #2 -> stall (wrong); #3 right; #4 had a merge -> merge (wrong)
    expect(m.flagged).toBe(1); // only p=0.1 is under the 0.25 threshold
    expect(m.flaggedStalled).toBe(1);
    expect(m.brier).toBeCloseTo((0.01 + 0.16 + 0.01 + 0.16) / 4);
  });

  it('bootstrap interval is paired, seeded, and brackets the point difference', () => {
    const y = Array.from({ length: 200 }, (_, i) => i % 3 !== 0);
    const model = y.map((v, i) => (i % 10 === 0 ? !v : v)); // 90% right
    const base = y.map(() => true); // majority: ~67% right
    const a = bootstrapAccuracyDiff(y, model, base);
    expect(a).toEqual(bootstrapAccuracyDiff(y, model, base));
    expect(a.lo).toBeLessThanOrEqual(a.diff);
    expect(a.hi).toBeGreaterThanOrEqual(a.diff);
    expect(a.lo).toBeGreaterThan(0);
    const same = bootstrapAccuracyDiff(y, base, base);
    expect([same.lo, same.diff, same.hi]).toEqual([0, 0, 0]);
  });

  it('refuses mismatched probabilities', () => {
    expect(() => metrics([row(1, true)], [], true)).toThrow();
  });
});

describe('TabPFN features', () => {
  it('reads conventional-commit prefixes, unknown ones as other', () => {
    expect(conventionalPrefix('feat(core)!: x')).toBe('feat');
    expect(conventionalPrefix('Fix: x')).toBe('fix');
    expect(conventionalPrefix('wip: x')).toBe('other');
    expect(conventionalPrefix('Update README')).toBe('none');
  });

  it('encodes in a fixed order and refuses a repo it was not trained on', () => {
    const v = encode(row(1, true, { title: 'docs: fix typo', body_head: 'Fixes #12' }), ['o/b', 'o/a']);
    expect(v[0]).toBe(1); // repo code
    expect(v[7]).toBe(1); // body references an issue
    expect(v[9]).toBe(1); // docs/typo title
    expect(v).toHaveLength(12);
    expect(() => encode(row(1, true), ['o/b'])).toThrow(/not one of the trained repos/);
  });

  it('the report says plainly when TabPFN loses to a baseline', () => {
    const m = metrics([row(1, true), row(2, false)], [0.4, 0.6], true);
    const e: PredictorEval = {
      repos: ['o/a'], excluded: [{ repo: 'o/m', reason: 'too little history' }],
      split: { train: [], test: [], testFrom: new Date(t0), testTo: new Date(t0), embargoed: 0 },
      overall: m, outside: null, perRepo: {}, model: 'fake', windows: { 'o/a': '2026-07-01T00:00:00.000Z' },
      ablation: { features: [], accuracy: 0.5, auc: null }, vsBest: { baseline: 'majority', diff: -0.5, lo: -1, hi: 0 },
    };
    const md = renderPredictorEval(e, 3);
    expect(md).toContain('does not clearly beat the best baseline');
    expect(md).toContain('Excluded: o/m');
  });
});

describe('digest: likely-to-stall section', () => {
  const base: DigestData = { nightId: 7, date: '2026-10-24', rows: [], errors: [] };

  it('is absent without predictions', () => {
    expect(renderDigest(base)).not.toContain('Likely to stall');
  });

  it('cites the predictor run and its held-out numbers', () => {
    const md = renderDigest({
      ...base,
      stall: {
        run: { id: 3, accuracy: 0.71, majority_accuracy: 0.56, rule_accuracy: 0.64, n_test: 233, report: 'docs/eval/tabpfn-2026-10-24-run3.md' },
        predicted: 5,
        flagged: [{ triage_id: 41, repo: 'temporalio/temporal', number: 12650, title: 'Allow MySQL schemas', p: 0.12 }],
      },
    });
    expect(md).toContain('## Likely to stall (1 of 5 open PRs)');
    expect(md).toContain('held-out run 3');
    expect(md).toContain('docs/eval/tabpfn-2026-10-24-run3.md');
    expect(md).toContain('71% on 233 past PRs vs 56% majority and 64% for a one-line rule');
    expect(md).toContain('- [41] temporal#12650 "Allow MySQL schemas": 12%');
  });
});
