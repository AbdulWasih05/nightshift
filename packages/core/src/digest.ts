// Morning digest for one night: under one screen, two headline lines first. Every number comes from the DB.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type pg from 'pg';
import { evalFileName, STALL_THRESHOLD as STALL_BELOW } from './tabpfn.ts';
import type { Bucket } from './types.ts';

export interface DigestRow {
  triage_id: number;
  repo: string;
  number: number;
  kind: 'pr' | 'issue';
  title: string;
  bucket: Bucket;
  confidence: number | null;
  reason: string;
  draft_reply: string | null;
  model_path: string;
  parse_ok: boolean;
  latency_ms: number | null;
  tokens_in: number | null;
  tokens_out: number | null;
}

export interface DigestData {
  nightId: number;
  date: string; // YYYY-MM-DD, night start in local time
  rows: DigestRow[];
  errors: { repo: string; number: number; stage: string; error: string }[];
  /** TabPFN predictions for this night's open PRs, with the held-out run they cite. Absent: section not shown. */
  stall?: StallSignal;
}

export interface StallSignal {
  run: { id: number; accuracy: number; majority_accuracy: number; rule_accuracy: number; n_test: number; report: string };
  predicted: number;
  flagged: { triage_id: number; repo: string; number: number; title: string; p: number }[];
}

/** Time estimate shown in the digest, labelled "est.": a human item ~2.5 min, a draft to approve ~0.5 min. */
export const EST_MIN_PER_HUMAN = 2.5;
export const EST_MIN_PER_DRAFT = 0.5;

const DRAFT_BUCKETS: Bucket[] = ['DUPLICATE', 'SPAM_OR_SLOP', 'OUT_OF_SCOPE', 'NEEDS_TESTS_OR_INFO'];
const MAX_LISTED = 8;

export async function loadDigest(db: pg.Pool, nightId: number): Promise<DigestData> {
  const night = await db.query<{ started_at: Date }>('SELECT started_at FROM nights WHERE id = $1', [nightId]);
  if (!night.rows[0]) throw new Error(`night ${nightId} not found`);
  const { rows } = await db.query<DigestRow>(
    `SELECT t.id AS triage_id, i.repo, i.number, i.kind, i.title, t.bucket, t.confidence, t.reason, t.draft_reply,
            t.model_path, t.parse_ok, t.latency_ms, t.tokens_in, t.tokens_out
       FROM triage t JOIN items i ON i.id = t.item_id JOIN nights n ON n.id = t.night_id
      -- Only the prompt the night ran with: offline replays of a candidate prompt share the night id.
      WHERE t.night_id = $1 AND t.prompt_version = n.prompt_version
      ORDER BY i.repo, i.number`,
    [nightId],
  );
  const errors = await db.query<DigestData['errors'][number]>(
    'SELECT repo, number, stage, error FROM collect_errors WHERE night_id = $1 ORDER BY id',
    [nightId],
  );
  return { nightId, date: localDate(night.rows[0].started_at), rows, errors: errors.rows, stall: await loadStall(db, nightId, rows) };
}

/** An optional section: any failure (tables not migrated yet, a transient error) drops it, never the digest. */
async function loadStall(db: pg.Pool, nightId: number, rows: DigestRow[]): Promise<StallSignal | undefined> {
  try {
    return await queryStall(db, nightId, rows);
  } catch (err) {
    console.warn(`digest: "likely to stall" section skipped: ${(err as Error).message}`);
    return undefined;
  }
}

async function queryStall(db: pg.Pool, nightId: number, rows: DigestRow[]): Promise<StallSignal | undefined> {
  // Every prediction cites a predictor_runs row (FK); the line is printed from that row, never from memory.
  const exists = await db.query<{ t: string | null }>("SELECT to_regclass('merge_predictions')::text AS t");
  if (!exists.rows[0]?.t) return undefined;
  const { rows: preds } = await db.query<{
    item_id: string; repo: string; number: number; p: number; run_id: number;
    accuracy: number; majority_accuracy: number; rule_accuracy: number; n_test: number; trained_at: Date;
  }>(
    `SELECT m.item_id, i.repo, i.number, m.p_merge_14d AS p, r.id AS run_id, r.accuracy, r.majority_accuracy, r.rule_accuracy, r.n_test, r.trained_at
       FROM merge_predictions m JOIN items i ON i.id = m.item_id JOIN predictor_runs r ON r.id = m.run_id
      WHERE m.night_id = $1 ORDER BY m.p_merge_14d, i.repo, i.number`,
    [nightId],
  );
  if (!preds.length) return undefined;
  const latest = preds.reduce((a, b) => (b.run_id > a.run_id ? b : a));
  const byKey = new Map(rows.map((r) => [`${r.repo}#${r.number}`, r]));
  const flagged = preds
    .filter((x) => x.run_id === latest.run_id && x.p < STALL_BELOW && byKey.has(`${x.repo}#${x.number}`))
    .map((x) => {
      const r = byKey.get(`${x.repo}#${x.number}`)!;
      return { triage_id: r.triage_id, repo: x.repo, number: x.number, title: r.title, p: x.p };
    });
  const { run_id, accuracy, majority_accuracy, rule_accuracy, n_test, trained_at } = latest;
  const report = `docs/eval/${evalFileName(trained_at.toISOString().slice(0, 10), run_id)}`;
  return { run: { id: run_id, accuracy, majority_accuracy, rule_accuracy, n_test, report }, predicted: preds.filter((x) => x.run_id === run_id).length, flagged };
}

function localDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const shortRepo = (repo: string) => repo.split('/')[1] ?? repo;
const oneLine = (s: string, max = 110) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/**
 * The digest file lists every item (the nightly labelling step reads all of them); the terminal summary is
 * the short version. `cap` limits each list, for the terminal only.
 */
export function renderDigest(d: DigestData, opts: { cap?: number } = {}): string {
  const cap = opts.cap ?? Number.POSITIVE_INFINITY;
  const human = d.rows.filter((r) => r.bucket === 'NEEDS_HUMAN');
  const drafts = d.rows.filter((r) => DRAFT_BUCKETS.includes(r.bucket) && r.draft_reply);
  const trivial = d.rows.filter((r) => r.bucket === 'TRIVIAL_SAFE');
  const other = d.rows.filter((r) => !human.includes(r) && !drafts.includes(r) && !trivial.includes(r));
  const est = Math.round(human.length * EST_MIN_PER_HUMAN + drafts.length * EST_MIN_PER_DRAFT);
  const more = (n: number) => (n > cap ? [`- …and ${n - cap} more (full list: \`nightshift digest --all\` or the digest file)`] : []);

  const out: string[] = [];
  out.push(`# Nightshift digest · ${d.date} (night ${d.nightId})`);
  out.push('');
  const draftWord = drafts.length === 1 ? 'drafted reply' : 'drafted replies';
  out.push(`**${human.length} need you (est. ${est} min) · ${drafts.length} ${draftWord} waiting for one click · ${trivial.length} trivial and safe**`);
  out.push(`Nothing was posted, labelled or closed. Every reply waits for your approval.`);
  out.push('');

  out.push(`## Needs you (${human.length})`);
  for (const r of human.slice(0, cap)) {
    out.push(`- [${r.triage_id}] ${shortRepo(r.repo)}#${r.number} ${r.kind === 'pr' ? 'PR' : 'issue'} "${oneLine(r.title, 60)}": ${oneLine(r.reason)}`);
  }
  out.push(...more(human.length), '');

  out.push(`## Drafted replies (${drafts.length}): \`nightshift approve <id>\``);
  for (const r of drafts.slice(0, cap)) {
    out.push(`- [${r.triage_id}] ${shortRepo(r.repo)}#${r.number} ${r.bucket}: "${oneLine(r.draft_reply!, 90)}"`);
  }
  out.push(...more(drafts.length), '');

  if (trivial.length) {
    out.push(`## Trivial and safe (${trivial.length})`);
    out.push(trivial.slice(0, cap).map((r) => `${shortRepo(r.repo)}#${r.number}`).join(', ') + (trivial.length > cap ? ', …' : ''));
    out.push('');
  }

  if (other.length) {
    out.push(`## Classified, no draft (${other.length})`);
    for (const r of other.slice(0, cap)) out.push(`- [${r.triage_id}] ${shortRepo(r.repo)}#${r.number} ${r.bucket}: ${oneLine(r.reason)}`);
    out.push(...more(other.length), '');
  }

  if (d.stall) {
    const { run, flagged, predicted } = d.stall;
    const p = (x: number) => `${Math.round(x * 100)}%`;
    out.push(`## Likely to stall (${flagged.length} of ${predicted} open PRs)`);
    out.push(
      `TabPFN, P(merge within 14 days of opening) under ${p(STALL_BELOW)}; PRs opened in the last 14 days only. ` +
        `Same method, held-out run ${run.id}: ${p(run.accuracy)} on ${run.n_test} past PRs vs ${p(run.majority_accuracy)} majority ` +
        `and ${p(run.rule_accuracy)} for a one-line rule (\`${run.report}\`).`,
    );
    for (const f of flagged.slice(0, cap)) out.push(`- [${f.triage_id}] ${shortRepo(f.repo)}#${f.number} "${oneLine(f.title, 60)}": ${p(f.p)}`);
    out.push(...more(flagged.length), '');
  }

  if (d.errors.length) {
    out.push(`## Could not process (${d.errors.length})`);
    for (const e of d.errors.slice(0, cap)) out.push(`- ${shortRepo(e.repo)}#${e.number} (${e.stage}): ${oneLine(e.error, 80)}`);
    out.push(...more(d.errors.length), '');
  }

  const byBucket = countBy(d.rows, (r) => r.bucket);
  const byModel = countBy(d.rows, (r) => r.model_path);
  const lat = d.rows.map((r) => r.latency_ms).filter((x): x is number => x !== null);
  const tokIn = sum(d.rows.map((r) => r.tokens_in ?? 0));
  const tokOut = sum(d.rows.map((r) => r.tokens_out ?? 0));
  const hosted = byModel.hosted ?? 0;
  out.push('<details><summary>Night stats</summary>');
  out.push('');
  out.push(`- Items triaged: ${d.rows.length} (${Object.entries(countBy(d.rows, (r) => shortRepo(r.repo))).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'})`);
  out.push(`- Buckets: ${Object.entries(byBucket).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`);
  out.push(`- Model path: ${Object.entries(byModel).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}; parse failures ${d.rows.filter((r) => !r.parse_ok).length}`);
  if (lat.length) out.push(`- Latency: median ${(median(lat) / 1000).toFixed(1)}s per item; tokens ${tokIn} in / ${tokOut} out`);
  out.push(hosted ? `- Model calls: ${d.rows.length - hosted} local ($0.00), ${hosted} on the hosted fallback` : `- Model calls: all local, $0.00`);
  out.push(`- "est." time assumes ${EST_MIN_PER_HUMAN} min per item that needs you and ${EST_MIN_PER_DRAFT} min per draft. It is an estimate, not a measurement.`);
  out.push('');
  out.push('</details>');
  return out.join('\n') + '\n';
}

/** Short terminal version: the two headline lines plus the first few "needs you" items. */
export function renderTerminalSummary(d: DigestData): string {
  const md = renderDigest(d, { cap: MAX_LISTED });
  return md.slice(0, md.indexOf('## Drafted replies')).replace(/\*\*/g, '').trimEnd();
}

export async function writeDigest(d: DigestData, dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  // One file per night: two nights on one date (Sunday's 02:00 run and the afternoon run) must not overwrite.
  const file = join(dir, `${d.date}-night${d.nightId}.md`);
  await writeFile(file, renderDigest(d), 'utf8');
  return file;
}

function countBy<T>(xs: T[], key: (x: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of xs) out[key(x)] = (out[key(x)] ?? 0) + 1;
  return out;
}
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}
