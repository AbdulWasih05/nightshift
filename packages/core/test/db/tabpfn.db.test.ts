// TabPFN features must use only what was known when the PR opened, and only rows whose label is observable.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { loadDigest } from '../../src/digest.ts';
import { startNight } from '../../src/nights.ts';
import { loadNightRows, loadTrainingRows } from '../../src/tabpfn.ts';
import { freshTestDb } from './helpers.ts';

let db: pg.Pool | null = null;
const REPO = 'o/r';
const COLLECTED = '2026-10-20T00:00:00Z';

async function pr(number: number, author: string, created: string, opts: { merged?: string; closed?: string; state?: string; updated?: string } = {}): Promise<number> {
  const { rows } = await db!.query<{ id: number }>(
    `INSERT INTO items (repo, number, kind, title, body, author, state, created_at, updated_at, closed_at, merged_at, collected_at, raw)
     VALUES ($1, $2, 'pr', 'fix: t', 'b', $3, $4, $5, $6, $7, $8, $9, '{}') RETURNING id`,
    [REPO, number, author, opts.state ?? (opts.closed ? 'closed' : 'open'), created, opts.updated ?? created, opts.closed ?? opts.merged ?? null, opts.merged ?? null, COLLECTED],
  );
  return rows[0]!.id;
}

beforeAll(async () => {
  db = await freshTestDb('tabpfn');
  if (!db) return;
  // Collection window opens 2026-07-01 (earliest updated_at in the repo).
  await pr(1, 'early', '2026-06-01T00:00:00Z', { updated: '2026-07-01T00:00:00Z' }); // opened before the window
  await pr(2, 'alice', '2026-08-01T00:00:00Z', { merged: '2026-08-03T00:00:00Z' }); // alice: merge before #3 opened
  await pr(3, 'alice', '2026-08-10T00:00:00Z', { merged: '2026-08-12T00:00:00Z' }); // the row under test
  await pr(4, 'alice', '2026-08-05T00:00:00Z', { merged: '2026-08-20T00:00:00Z' }); // merged AFTER #3 opened
  await pr(5, 'bob', '2026-10-15T00:00:00Z'); // too young: opened 5 days before collection
  await pr(6, 'dependabot[bot]', '2026-08-15T00:00:00Z', { merged: '2026-08-15T01:00:00Z' });
  await pr(7, 'bob', '2026-09-01T00:00:00Z'); // open for 7 weeks: already missed the 14-day horizon
});
afterAll(async () => {
  await db?.end();
});

describe.skipIf(!process.env.TEST_DATABASE_URL)('TabPFN features (needs Postgres)', () => {
  it('has a database (TEST_DATABASE_URL is set, so an unreachable Postgres is a failure, not a pass)', () => {
    expect(db).not.toBeNull();
  });

  it('counts only author history from before the PR opened (no outcome leakage)', async () => {
    if (!db) return;
    const rows = await loadTrainingRows(db, [REPO]);
    const r3 = rows.find((r) => r.number === 3)!;
    expect(r3.author_prs_30d).toBe(2); // #2 and #4 were opened before #3
    expect(r3.author_merged_30d).toBe(1); // #2 only; #4 merged after #3 opened
    expect(r3.merged_14d).toBe(true);
  });

  it('excludes PRs opened before the window warm-up, PRs too young to have a label, and bots', async () => {
    if (!db) return;
    const numbers = (await loadTrainingRows(db, [REPO])).map((r) => r.number).sort();
    expect(numbers).toEqual([2, 3, 4, 7]);
  });

  it('serves only open PRs still inside the horizon, triaged on the night; the digest cites the run behind each number', async () => {
    if (!db) return;
    const night = await startNight(db, [REPO], 'v1');
    await db.query("UPDATE nights SET started_at = '2026-10-20T00:00:00Z' WHERE id = $1", [night]);
    const id = async (n: number) => (await db!.query<{ id: number }>('SELECT id FROM items WHERE number = $1', [n])).rows[0]!.id;
    for (const n of [3, 5, 7]) {
      await db.query(
        `INSERT INTO triage (item_id, night_id, prompt_version, bucket, reason, input, parse_ok, model_path)
         VALUES ($1, $2, 'v1', 'NEEDS_HUMAN', 'r', '{}', true, 'gemma3:4b')`,
        [await id(n), night],
      );
    }
    // #3 is merged, #7 is open but opened 7 weeks before the night: only #5 is a live question.
    expect((await loadNightRows(db, night, [REPO])).map((r) => r.number)).toEqual([5]);
    expect((await loadDigest(db, night)).stall).toBeUndefined();

    const run = (await db.query<{ id: number }>(
      `INSERT INTO predictor_runs (trained_at, repos, n_train, n_test, test_from, test_to, accuracy, majority_accuracy, rule_accuracy, auc, brier, features, model, details)
       VALUES ('2026-10-24T08:00:00Z', $1, 100, 40, now(), now(), 0.7, 0.55, 0.6, 0.75, 0.2, '{}', 'fake', '{}') RETURNING id`,
      [[REPO]],
    )).rows[0]!.id;
    await db.query('INSERT INTO merge_predictions (item_id, night_id, run_id, p_merge_14d) VALUES ($1, $2, $3, 0.1), ($4, $2, $3, 0.9)', [await id(5), night, run, await id(3)]);
    const stall = (await loadDigest(db, night)).stall!;
    expect(stall.run).toMatchObject({ id: run, accuracy: 0.7, majority_accuracy: 0.55, rule_accuracy: 0.6, n_test: 40, report: `docs/eval/tabpfn-2026-10-24-run${run}.md` });
    expect(stall.predicted).toBe(2);
    expect(stall.flagged.map((f) => f.number)).toEqual([5]);

    // Tables missing (worker ahead of the migration): the section is dropped, the digest still loads.
    await db.query('ALTER TABLE merge_predictions RENAME TO merge_predictions_hidden');
    try {
      expect((await loadDigest(db, night)).stall).toBeUndefined();
    } finally {
      await db.query('ALTER TABLE merge_predictions_hidden RENAME TO merge_predictions');
    }
  });
});
