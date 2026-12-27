// TabPFN "likely to stall": will this PR merge within 14 days of opening? Trained on the repo history stored
// in Postgres, evaluated on a later held-out slice against two baselines, and used in the digest for one line.
// The prediction never reaches the triage model (TriageInput.p_merge stays null): feeding it in would be a
// prompt change and would muddy the prompt-version eval.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type pg from 'pg';

/** History window for the author features, and the warm-up after a repo's collection window opens. */
export const LOOKBACK_DAYS = 30;
/** Label horizon: merged within this many days of opening. Training rows must be at least this old. */
export const HORIZON_DAYS = 14;
/** The digest flags a PR as likely to stall below this P(merge in 14d). Fixed before the first eval. */
export const STALL_THRESHOLD = 0.25;
/** TabPFN v2 is meant for small contexts on CPU; keep the most recent rows. */
export const MAX_TRAIN = 1000;

export const PREFIXES = ['none', 'feat', 'fix', 'docs', 'chore', 'test', 'refactor', 'ci', 'perf', 'build', 'other'] as const;
export const FEATURES = [
  'repo',
  'is_member',
  'author_prs_30d',
  'author_merged_30d',
  'author_closed_unmerged_30d',
  'title_len',
  'body_len',
  'body_refs_issue',
  'conventional_prefix',
  'docs_or_typo_title',
  'created_dow',
  'created_hour_utc',
] as const;
export const CATEGORICAL = ['repo', 'conventional_prefix', 'created_dow'] as const;
/**
 * Title, body and author_association are stored as their latest snapshot, not as they were when the PR opened
 * (a PR is often retitled, or gains "Fixes #N", before merge). The eval reports an ablation without the text
 * features so the effect of that possible leak is visible.
 */
export const SNAPSHOT_TEXT = ['title_len', 'body_len', 'body_refs_issue', 'conventional_prefix', 'docs_or_typo_title'] as const;

export interface FeatureRow {
  item_id: number;
  repo: string;
  number: number;
  title: string;
  created_at: Date;
  merged_14d: boolean;
  is_member: boolean;
  author_prs_30d: number;
  author_merged_30d: number;
  author_closed_unmerged_30d: number;
  title_len: number;
  body_len: number;
  body_head: string;
}

// One query for training and serving, so the features cannot drift apart. Author history is counted only from
// events strictly before the PR was opened, inside the lookback window, in the same repo. Bots are excluded.
const FEATURE_SQL = (where: string) => `
  WITH w AS (SELECT repo, min(updated_at) AS ws FROM items GROUP BY repo)
  SELECT i.id::int AS item_id, i.repo, i.number, i.title, i.created_at,
         (i.merged_at IS NOT NULL AND i.merged_at - i.created_at <= make_interval(days => ${HORIZON_DAYS})) AS merged_14d,
         coalesce(i.author_association IN ('OWNER', 'MEMBER', 'COLLABORATOR'), false) AS is_member,
         h.prs::int AS author_prs_30d, h.merged::int AS author_merged_30d, h.closed_unmerged::int AS author_closed_unmerged_30d,
         length(i.title) AS title_len, length(i.body) AS body_len, left(i.body, 4000) AS body_head
    FROM items i JOIN w USING (repo)
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE p.created_at >= i.created_at - make_interval(days => ${LOOKBACK_DAYS}) AND p.created_at < i.created_at) AS prs,
             count(*) FILTER (WHERE p.merged_at >= i.created_at - make_interval(days => ${LOOKBACK_DAYS}) AND p.merged_at < i.created_at) AS merged,
             count(*) FILTER (WHERE p.merged_at IS NULL AND p.closed_at >= i.created_at - make_interval(days => ${LOOKBACK_DAYS})
                                AND p.closed_at < i.created_at) AS closed_unmerged
        FROM items p
       WHERE p.repo = i.repo AND p.kind = 'pr' AND p.author = i.author AND p.id <> i.id
    ) h
   WHERE i.kind = 'pr' AND i.author NOT LIKE '%[bot]' AND ${where}
   ORDER BY i.created_at, i.id`;

/**
 * Training rows. The corpus was backfilled by *updated* date, so a PR opened before a repo's collection window
 * is only present if something happened to it recently (survivor bias: mostly still open). Only PRs opened at
 * least LOOKBACK_DAYS into the window are used, which also makes every author-history count complete. A row
 * must have been collected at least HORIZON_DAYS after it opened, so its label is observable.
 */
export async function loadTrainingRows(db: pg.Pool, repos: string[]): Promise<FeatureRow[]> {
  const { rows } = await db.query<FeatureRow>(
    FEATURE_SQL(`i.repo = ANY($1)
      AND i.created_at >= w.ws + make_interval(days => ${LOOKBACK_DAYS})
      AND i.created_at <= i.collected_at - make_interval(days => ${HORIZON_DAYS})`),
    [repos],
  );
  return rows;
}

/**
 * Serving rows: open, non-bot PRs triaged on this night with the night's own prompt, in the given repos. Only
 * PRs still inside the 14-day horizon when the night started (an older open PR has already missed it), and only
 * ones whose author history is complete, the same population the model was trained and evaluated on.
 */
export async function loadNightRows(db: pg.Pool, nightId: number, repos: string[]): Promise<FeatureRow[]> {
  const { rows } = await db.query<FeatureRow>(
    FEATURE_SQL(`i.repo = ANY($2) AND i.state = 'open'
      AND i.created_at >= w.ws + make_interval(days => ${LOOKBACK_DAYS})
      AND i.created_at > (SELECT started_at FROM nights WHERE id = $1) - make_interval(days => ${HORIZON_DAYS})
      AND i.id IN (
      SELECT t.item_id FROM triage t JOIN nights n ON n.id = t.night_id WHERE t.night_id = $1 AND t.prompt_version = n.prompt_version)`),
    [nightId, repos],
  );
  return rows;
}

const REFS_ISSUE = /\b(fix(e[sd])?|close[sd]?|resolve[sd]?)\s+([\w.-]+\/[\w.-]+)?#\d+/i;
const DOCS_TITLE = /\b(docs?|typos?|readme|documentation|comments?)\b/i;
const PREFIX = /^\s*([a-z]+)(\([^)]*\))?!?:/i;

export function conventionalPrefix(title: string): (typeof PREFIXES)[number] {
  const m = PREFIX.exec(title);
  if (!m) return 'none';
  const p = m[1]!.toLowerCase();
  return (PREFIXES as readonly string[]).includes(p) ? (p as (typeof PREFIXES)[number]) : 'other';
}

/** Numeric matrix row in FEATURES order. Categorical columns are integer codes. */
export function encode(r: FeatureRow, repos: string[]): number[] {
  const repoCode = repos.indexOf(r.repo);
  if (repoCode < 0) throw new Error(`${r.repo} is not one of the trained repos`);
  return [
    repoCode,
    r.is_member ? 1 : 0,
    r.author_prs_30d,
    r.author_merged_30d,
    r.author_closed_unmerged_30d,
    r.title_len,
    r.body_len,
    REFS_ISSUE.test(r.body_head) ? 1 : 0,
    PREFIXES.indexOf(conventionalPrefix(r.title)),
    DOCS_TITLE.test(r.title) ? 1 : 0,
    r.created_at.getUTCDay(),
    r.created_at.getUTCHours(),
  ];
}

export interface Split {
  train: FeatureRow[];
  test: FeatureRow[];
  testFrom: Date;
  testTo: Date;
  embargoed: number;
}

/**
 * Time-ordered split: the latest `testFrac` of rows is the test set. Training rows opened within
 * HORIZON_DAYS before the first test row are dropped (their labels resolve inside the test period).
 * Training keeps the most recent MAX_TRAIN rows.
 */
export function timeSplit(rows: FeatureRow[], testFrac = 0.3): Split {
  if (rows.length < 10) throw new Error(`only ${rows.length} eligible rows; not enough to evaluate`);
  const sorted = [...rows].sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || a.item_id - b.item_id);
  const nTest = Math.ceil(sorted.length * testFrac);
  const test = sorted.slice(sorted.length - nTest);
  const testFrom = test[0]!.created_at;
  const cutoff = testFrom.getTime() - HORIZON_DAYS * 86_400_000;
  const before = sorted.slice(0, sorted.length - nTest);
  const kept = before.filter((r) => r.created_at.getTime() < cutoff);
  return { train: kept.slice(-MAX_TRAIN), test, testFrom, testTo: test[test.length - 1]!.created_at, embargoed: before.length - kept.length };
}

/** Rule baseline: a member, or an author with a merge in the last 30 days, gets merged. */
export const rulePredictsMerge = (r: FeatureRow) => r.is_member || r.author_merged_30d > 0;

export interface Metrics {
  n: number;
  positives: number;
  accuracy: number;
  majorityAccuracy: number;
  ruleAccuracy: number;
  auc: number | null;
  brier: number;
  /** PRs with p < STALL_THRESHOLD, and how many of them really did not merge within the horizon. */
  flagged: number;
  flaggedStalled: number;
  stallBaseRate: number;
}

/** `p` is P(merged within the horizon) per test row; `trainMajority` is the majority class of the training set. */
export function metrics(test: FeatureRow[], p: number[], trainMajority: boolean): Metrics {
  if (test.length !== p.length) throw new Error(`have ${p.length} probabilities for ${test.length} rows`);
  const y = test.map((r) => r.merged_14d);
  const n = y.length;
  const acc = (pred: boolean[]) => pred.filter((v, i) => v === y[i]).length / n;
  const flaggedIdx = p.map((v, i) => (v < STALL_THRESHOLD ? i : -1)).filter((i) => i >= 0);
  return {
    n,
    positives: y.filter(Boolean).length,
    accuracy: acc(p.map((v) => v >= 0.5)),
    majorityAccuracy: acc(y.map(() => trainMajority)),
    ruleAccuracy: acc(test.map(rulePredictsMerge)),
    auc: auc(y, p),
    brier: p.reduce((s, v, i) => s + (v - (y[i] ? 1 : 0)) ** 2, 0) / n,
    flagged: flaggedIdx.length,
    flaggedStalled: flaggedIdx.filter((i) => !y[i]).length,
    stallBaseRate: y.filter((v) => !v).length / n,
  };
}

/** Rank-based AUC (Mann-Whitney U), ties counted half. Null when the test set has one class only. */
export function auc(y: boolean[], p: number[]): number | null {
  const pos = p.filter((_, i) => y[i]);
  const neg = p.filter((_, i) => !y[i]);
  if (!pos.length || !neg.length) return null;
  let wins = 0;
  for (const a of pos) for (const b of neg) wins += a > b ? 1 : a === b ? 0.5 : 0;
  return wins / (pos.length * neg.length);
}

/**
 * Paired bootstrap of (model accuracy - baseline accuracy) on the same test rows: a 95% interval, seeded so a
 * rerun prints the same numbers. With ~230 test rows one accuracy point is noise; "beats" needs the interval > 0.
 */
export function bootstrapAccuracyDiff(y: boolean[], model: boolean[], baseline: boolean[], resamples = 2000, seed = 1): { diff: number; lo: number; hi: number } {
  const n = y.length;
  const hit = (pred: boolean[], i: number) => (pred[i] === y[i] ? 1 : 0);
  const diffs: number[] = [];
  let state = seed >>> 0;
  const rand = () => {
    state = (state + 0x6d2b79f5) >>> 0; // mulberry32
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let b = 0; b < resamples; b++) {
    let d = 0;
    for (let k = 0; k < n; k++) {
      const i = Math.floor(rand() * n);
      d += hit(model, i) - hit(baseline, i);
    }
    diffs.push(d / n);
  }
  diffs.sort((a, b) => a - b);
  let point = 0;
  for (let i = 0; i < n; i++) point += hit(model, i) - hit(baseline, i);
  return { diff: point / n, lo: diffs[Math.floor(0.025 * resamples)]!, hi: diffs[Math.ceil(0.975 * resamples) - 1]! };
}

// ---- sidecar client -------------------------------------------------------------------------------------

export const tabpfnUrl = () => process.env.TABPFN_URL ?? 'http://127.0.0.1:8765';

export interface FitPredict {
  probs: number[];
  model: string;
}

/**
 * Fit on (X, y) and return P(class 1) for each row of `predict`. The sidecar gets numbers only: no text, no
 * logins. `keep` selects a subset of FEATURES (for the ablation); rows are always encoded in FEATURES order.
 */
export async function fitPredict(
  train: number[][],
  y: boolean[],
  predict: number[][],
  url = tabpfnUrl(),
  keep: readonly string[] = FEATURES,
): Promise<FitPredict> {
  const idx = keep.map((c) => (FEATURES as readonly string[]).indexOf(c));
  if (idx.some((i) => i < 0)) throw new Error(`unknown feature in ${keep.join(', ')}`);
  const pick = (m: number[][]) => m.map((r) => idx.map((i) => r[i]!));
  const res = await fetch(`${url}/fit_predict`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      columns: keep,
      categorical: CATEGORICAL.filter((c) => keep.includes(c)).map((c) => keep.indexOf(c)),
      train: { X: pick(train), y: y.map((v) => (v ? 1 : 0)) },
      predict: { X: pick(predict) },
    }),
    signal: AbortSignal.timeout(15 * 60_000),
  });
  if (!res.ok) throw new Error(`TabPFN sidecar ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = (await res.json()) as FitPredict;
  if (!Array.isArray(body.probs) || body.probs.length !== predict.length || body.probs.some((v) => typeof v !== 'number' || v < 0 || v > 1)) {
    throw new Error('TabPFN sidecar returned malformed probabilities');
  }
  return body;
}

async function healthy(url: string): Promise<boolean> {
  try {
    return (await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
}

/** Stop the sidecar and its children. On Windows the venv python.exe is a launcher; the server is its child. */
function stopTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill();
}

/**
 * Run `fn` with the sidecar up. A sidecar already answering at TABPFN_URL is used as is. Otherwise, for a local
 * URL only, start one from sidecars/tabpfn/.venv (output to sidecars/tabpfn/sidecar.log) and stop it afterwards:
 * nothing heavy idles between runs.
 */
export async function withSidecar<T>(root: string, fn: (url: string) => Promise<T>): Promise<T> {
  const url = tabpfnUrl();
  if (await healthy(url)) return fn(url);
  const u = new URL(url);
  if (!['127.0.0.1', 'localhost'].includes(u.hostname)) throw new Error(`TabPFN sidecar at ${url} is not answering`);
  const dir = join(root, 'sidecars', 'tabpfn');
  const py = process.platform === 'win32' ? join(dir, '.venv', 'Scripts', 'python.exe') : join(dir, '.venv', 'bin', 'python');
  if (!existsSync(py)) throw new Error(`TabPFN sidecar is not running at ${url} and ${py} does not exist; see sidecars/tabpfn/README.md`);
  const log = join(dir, 'sidecar.log');
  const fd = openSync(log, 'a');
  let spawnError: Error | null = null;
  const child = spawn(py, ['-m', 'uvicorn', 'app:app', '--host', u.hostname, '--port', u.port || '8765'], { cwd: dir, stdio: ['ignore', fd, fd] });
  child.on('error', (err) => {
    spawnError = err;
  });
  try {
    const deadline = Date.now() + 180_000;
    while (!(await healthy(url))) {
      if (spawnError) throw new Error(`TabPFN sidecar failed to start: ${(spawnError as Error).message}`);
      if (child.exitCode !== null) throw new Error(`TabPFN sidecar exited with code ${child.exitCode}; see ${log}`);
      if (Date.now() > deadline) throw new Error(`TabPFN sidecar did not become healthy within 180s; see ${log}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
    return await fn(url);
  } finally {
    stopTree(child);
    closeSync(fd);
  }
}

// ---- evaluation, predictions and report -----------------------------------------------------------------

export interface PredictorEval {
  repos: string[];
  /** Per repo: start of its collection window (earliest stored updated_at) when this eval ran. */
  windows: Record<string, string>;
  excluded: { repo: string; reason: string }[];
  split: Split;
  overall: Metrics;
  outside: Metrics | null;
  perRepo: Record<string, Metrics>;
  /** Same split, without the snapshot text features. */
  ablation: { features: string[]; accuracy: number; auc: number | null };
  /** TabPFN minus the better baseline on the same test rows, paired bootstrap 95% interval. */
  vsBest: { baseline: 'majority' | 'rule'; diff: number; lo: number; hi: number };
  model: string;
}

export async function evaluatePredictor(db: pg.Pool, repos: string[], url: string): Promise<PredictorEval> {
  const all = await loadTrainingRows(db, repos);
  const excluded = repos
    .filter((r) => !all.some((x) => x.repo === r))
    .map((repo) => ({ repo, reason: `no PRs opened ${LOOKBACK_DAYS}+ days into its collection window and ${HORIZON_DAYS}+ days before collection` }));
  const used = repos.filter((r) => all.some((x) => x.repo === r));
  const ws = await db.query<{ repo: string; ws: Date }>('SELECT repo, min(updated_at) AS ws FROM items WHERE repo = ANY($1) GROUP BY repo', [used]);
  const split = timeSplit(all);
  const y = split.train.map((r) => r.merged_14d);
  const majority = y.filter(Boolean).length * 2 >= y.length;
  const Xtrain = split.train.map((r) => encode(r, used));
  const Xtest = split.test.map((r) => encode(r, used));
  const { probs, model } = await fitPredict(Xtrain, y, Xtest, url);
  const noText = FEATURES.filter((f) => !(SNAPSHOT_TEXT as readonly string[]).includes(f));
  const abl = await fitPredict(Xtrain, y, Xtest, url, noText);
  const slice = (keep: (r: FeatureRow) => boolean) => {
    const idx = split.test.map((r, i) => (keep(r) ? i : -1)).filter((i) => i >= 0);
    return idx.length ? metrics(idx.map((i) => split.test[i]!), idx.map((i) => probs[i]!), majority) : null;
  };
  const perRepo: Record<string, Metrics> = {};
  for (const r of used) {
    const m = slice((x) => x.repo === r);
    if (m) perRepo[r] = m;
  }
  const overall = metrics(split.test, probs, majority);
  const yTest = split.test.map((r) => r.merged_14d);
  const best = overall.ruleAccuracy >= overall.majorityAccuracy ? 'rule' : 'majority';
  const basePred = best === 'rule' ? split.test.map(rulePredictsMerge) : split.test.map(() => majority);
  return {
    repos: used,
    windows: Object.fromEntries(ws.rows.map((r) => [r.repo, r.ws.toISOString()])),
    excluded,
    split,
    overall,
    outside: slice((r) => !r.is_member),
    perRepo,
    ablation: { features: noText, accuracy: abl.probs.filter((p, i) => p >= 0.5 === yTest[i]).length / yTest.length, auc: auc(yTest, abl.probs) },
    vsBest: { baseline: best, ...bootstrapAccuracyDiff(yTest, probs.map((p) => p >= 0.5), basePred) },
    model,
  };
}

/** Everything the report prints, minus the row lists. Stored with the run so each number has a DB row behind it. */
export function evalDetails(e: PredictorEval) {
  const { split, ...rest } = e;
  return { ...rest, split: { n_train: split.train.length, n_test: split.test.length, embargoed: split.embargoed, testFrom: split.testFrom, testTo: split.testTo } };
}

export async function savePredictorRun(db: pg.Pool, e: PredictorEval): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO predictor_runs (repos, n_train, n_test, test_from, test_to, accuracy, majority_accuracy, rule_accuracy, auc, brier, features, model, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
    [e.repos, e.split.train.length, e.split.test.length, e.split.testFrom, e.split.testTo, e.overall.accuracy, e.overall.majorityAccuracy,
      e.overall.ruleAccuracy, e.overall.auc, e.overall.brier, [...FEATURES], e.model, JSON.stringify(evalDetails(e))],
  );
  return rows[0]!.id;
}

/**
 * Score tonight's open PRs. The model is refit on every eligible row (TabPFN learns in context; there is no
 * stored model) with the same method the cited held-out run evaluated. Refuses if that run used a different
 * feature set or model, so the digest never cites an eval of something else. All-or-nothing per night.
 */
export async function predictNight(db: pg.Pool, nightId: number, url: string): Promise<{ runId: number; predicted: number; flagged: number }> {
  const run = (
    await db.query<{ id: number; repos: string[]; features: string[]; model: string }>('SELECT id, repos, features, model FROM predictor_runs ORDER BY id DESC LIMIT 1')
  ).rows[0];
  if (!run) throw new Error('no predictor_runs row yet: run `nightshift tabpfn eval` first');
  if (run.features.join(',') !== FEATURES.join(',')) throw new Error(`predictor run ${run.id} used other features; rerun \`nightshift tabpfn eval\``);
  const rows = await loadNightRows(db, nightId, run.repos);
  if (!rows.length) return { runId: run.id, predicted: 0, flagged: 0 };
  const train = (await loadTrainingRows(db, run.repos)).slice(-MAX_TRAIN);
  const { probs, model } = await fitPredict(
    train.map((r) => encode(r, run.repos)),
    train.map((r) => r.merged_14d),
    rows.map((r) => encode(r, run.repos)),
    url,
  );
  if (model !== run.model) throw new Error(`sidecar runs ${model} but predictor run ${run.id} evaluated ${run.model}; rerun \`nightshift tabpfn eval\``);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    for (const [i, r] of rows.entries()) {
      await client.query(
        `INSERT INTO merge_predictions (item_id, night_id, run_id, p_merge_14d) VALUES ($1, $2, $3, $4)
         ON CONFLICT (item_id, night_id) DO UPDATE SET run_id = EXCLUDED.run_id, p_merge_14d = EXCLUDED.p_merge_14d, created_at = now()`,
        [r.item_id, nightId, run.id, probs[i]],
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  return { runId: run.id, predicted: rows.length, flagged: probs.filter((p) => p < STALL_THRESHOLD).length };
}

const pct = (x: number | null) => (x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
const pts = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}`;
const day = (d: Date) => d.toISOString().slice(0, 10);

export const evalFileName = (date: string, runId: number) => `tabpfn-${date}-run${runId}.md`;

export function renderPredictorEval(e: PredictorEval, runId: number | null): string {
  const o: string[] = [];
  const row = (name: string, m: Metrics) =>
    `| ${name} | ${m.n} | ${pct(m.positives / m.n)} | **${pct(m.accuracy)}** | ${pct(m.majorityAccuracy)} | ${pct(m.ruleAccuracy)} | ${m.auc === null ? 'n/a' : m.auc.toFixed(3)} | ${m.brier.toFixed(3)} | ${m.flagged ? `${m.flaggedStalled}/${m.flagged} (${pct(m.flaggedStalled / m.flagged)}) vs base ${pct(m.stallBaseRate)}` : `none flagged (base ${pct(m.stallBaseRate)})`} |`;
  o.push(`# TabPFN eval: will a PR merge within ${HORIZON_DAYS} days?${runId ? ` (predictor run ${runId})` : ''}`);
  o.push('');
  o.push(`Generated by \`pnpm nightshift tabpfn eval\` from the \`items\` table; every number below is stored in \`predictor_runs.details\`${runId ? ` (id ${runId})` : ''}. Do not edit by hand.`);
  o.push('');
  o.push(`- Model: ${e.model}. Features (${FEATURES.length}): ${FEATURES.join(', ')}.`);
  o.push(`- Label: merged within ${HORIZON_DAYS} days of opening. Bots excluded.`);
  o.push(
    `- Rows: PRs opened at least ${LOOKBACK_DAYS} days into each repo's collection window and at least ${HORIZON_DAYS} days before collection. ` +
      `The corpus was backfilled by update date, so PRs opened before the window are only present if still active (survivor bias) and are left out. ` +
      `Window starts: ${Object.entries(e.windows).map(([r, w]) => `${r} ${w.slice(0, 10)}`).join(', ')}.`,
  );
  o.push(
    `- Split by time: train ${e.split.train.length} rows (latest ${MAX_TRAIN} at most; ${e.split.embargoed} dropped in the ${HORIZON_DAYS}-day embargo before the test period), ` +
      `test ${e.split.test.length} rows opened ${day(e.split.testFrom)} to ${day(e.split.testTo)}.`,
  );
  o.push(`- Baselines: majority class of the training set; rule "author is a member, or had a PR merged in the last ${LOOKBACK_DAYS} days".`);
  o.push(`- Stall flag: P(merge) < ${STALL_THRESHOLD}. "Flag precision" = flagged PRs that really did not merge in ${HORIZON_DAYS} days.`);
  for (const x of e.excluded) o.push(`- Excluded: ${x.repo} (${x.reason}).`);
  o.push('');
  o.push('| Slice | Test PRs | Merged | TabPFN acc | Majority acc | Rule acc | AUC | Brier | Flag precision |');
  o.push('|---|---|---|---|---|---|---|---|---|');
  o.push(row('all', e.overall));
  if (e.outside) o.push(row('outside contributors', e.outside));
  for (const [repo, m] of Object.entries(e.perRepo)) o.push(row(repo, m));
  o.push('');
  const v = e.vsBest;
  o.push(`TabPFN vs the ${v.baseline} baseline on the same ${e.overall.n} test PRs: ${pts(v.diff)} accuracy points (paired bootstrap 95% interval ${pts(v.lo)} to ${pts(v.hi)}).`);
  o.push(v.lo > 0 ? 'TabPFN beats the best baseline on this held-out slice.' : '**TabPFN does not clearly beat the best baseline on this held-out slice** (the interval includes zero or is below it).');
  o.push('');
  o.push(
    `Ablation without the snapshot text features (${SNAPSHOT_TEXT.join(', ')}; stored as their latest version, not as at opening, so they may leak the outcome): ` +
      `accuracy ${pct(e.ablation.accuracy)}, AUC ${e.ablation.auc === null ? 'n/a' : e.ablation.auc.toFixed(3)}. ` +
      '`is_member` is also a current snapshot; the rule baseline shares that caveat.',
  );
  return o.join('\n') + '\n';
}

export async function writePredictorEval(e: PredictorEval, runId: number, dir: string, date: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const file = join(dir, evalFileName(date, runId));
  await writeFile(file, renderPredictorEval(e, runId), 'utf8');
  return file;
}
