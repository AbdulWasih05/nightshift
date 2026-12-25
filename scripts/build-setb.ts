// Chooses the dev set and Set B by rule, before any language model sees them. Uses only the embedding model and SQL.
// Writes docs/eval/sets/dev.json and setB.json. The pairs are scored outside the corpus, so they cannot turn up as
// candidates for Set A. Usage: npx tsx scripts/build-setb.ts
import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';
import { closePool, getPool } from '../packages/core/src/db.ts';
import { findDuplicates, fuse, titleLexemes, type HybridCandidate, type Row } from '../packages/core/src/duplicates.ts';
import { embedText, ollamaEmbedder } from '../packages/core/src/embed.ts';

const REPO = 'mastra-ai/mastra';
const [owner, name] = REPO.split('/');
const DOCS = join(import.meta.dirname, '..', 'docs');
const DEV = 5;
const TARGET = 20;
const MINIMUM = 10;
/** A checkbox in Mastra's bug form, on most reports. It says nothing about the outcome, so the leak check skips it. */
const FORM_LINE = /I have searched the existing issues to make sure this is not a duplicate/gi;

interface Text { number: number; title: string; body: string; createdAt: string; closedAt: string | null }

const { GITHUB_TOKEN: _t, ...env } = process.env;
const graphql = (query: string) => JSON.parse(execFileSync('gh', ['api', 'graphql', '-f', `query=${query}`], { encoding: 'utf8', env, maxBuffer: 1 << 26 })).data;

function markedDuplicates(): { number: number; original: number | null }[] {
  const out: { number: number; original: number | null }[] = [];
  for (let after = ''; ; ) {
    const { search: s } = graphql(
      `{ search(type: ISSUE, first: 50, ${after ? `after: "${after}",` : ''} query: "repo:${REPO} is:issue is:closed reason:duplicate") { pageInfo { hasNextPage endCursor } nodes { ... on Issue { number duplicateOf { number repository { nameWithOwner } } } } } }`,
    );
    for (const i of s.nodes) out.push({ number: i.number, original: i.duplicateOf?.repository.nameWithOwner === REPO ? i.duplicateOf.number : null });
    if (!s.pageInfo.hasNextPage) return out;
    after = s.pageInfo.endCursor;
  }
}

function texts(numbers: number[]): Map<number, Text> {
  const out = new Map<number, Text>();
  for (let i = 0; i < numbers.length; i += 25) {
    const parts = numbers.slice(i, i + 25).map((n) => `i${n}: issue(number: ${n}) { number title body createdAt closedAt }`);
    for (const t of Object.values(graphql(`{ repository(owner: "${owner}", name: "${name}") { ${parts.join(' ')} } }`).repository) as Text[]) out.set(t.number, t);
  }
  return out;
}

/** Final rule (2026-12-26): the pair leaks only if either item names the other or calls itself a duplicate. */
const SELF_DECLARED = /\bdup(licate)?s? (of|to)\b|\bduplicates? #|\b(is|be|was|as) (an? )?(possible |likely |potential )?duplicate\b(?! \w)/i;
function namesOther(t: Text, other: number): boolean {
  return new RegExp(`(#|issues/|pull/|discussions/)${other}\\b`).test(`${t.title}\n${t.body}`);
}
function leaks(a: Text, b: Text): boolean {
  const declares = (t: Text) => SELF_DECLARED.test(`${t.title}\n${t.body}`.replace(FORM_LINE, ''));
  return namesOther(a, b.number) || namesOther(b, a.number) || declares(a) || declares(b);
}

/** The shipped gate (fuse) applied to one pair, as if both ranked first in their half of the search. */
async function scorePair(db: pg.Pool, item: Text, cand: Text, sim: number): Promise<HybridCandidate | null> {
  const { rows } = await db.query<{ shorter: number; shared: string[]; hit: boolean }>(
    `WITH p AS (SELECT $1::text AS mt, $2::text AS ct, $3::text AS cb),
          l AS (SELECT ${titleLexemes('mt')} AS mine, ${titleLexemes('ct')} AS theirs,
                       setweight(to_tsvector('english', ct), 'A') || setweight(to_tsvector('english', left(cb, 400)), 'B') AS tsv FROM p)
     SELECT least(cardinality(mine), cardinality(theirs)) AS shorter,
            ARRAY(SELECT unnest(theirs) INTERSECT SELECT unnest(mine)) AS shared,
            cardinality(mine) > 0 AND tsv @@ to_tsquery('simple', array_to_string(mine, ' | ')) AS hit FROM l`,
    [item.title, cand.title, cand.body],
  );
  const r = rows[0]!;
  const row: Row = {
    number: cand.number, title: cand.title, state: cand.closedAt && cand.closedAt <= item.createdAt ? 'closed' : 'open',
    vector_sim: sim, vector_rank: 1, keyword_rank: r.hit ? 1 : null, shorter_terms: r.shorter, shared: r.shared,
  };
  return fuse([row])[0] ?? null;
}

const cosine = (a: number[], b: number[]) => {
  let dot = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i]! * b[i]!; x += a[i]! ** 2; y += b[i]! ** 2; }
  return dot / Math.sqrt(x * y);
};

const db = getPool();
try {
  const marked = markedDuplicates();
  const older = marked.filter((m) => m.original !== null && m.original < m.number).sort((a, b) => a.number - b.number) as { number: number; original: number }[];
  const text = texts([...new Set(older.flatMap((p) => [p.number, p.original]))]);
  const clean = older.filter((p) => !leaks(text.get(p.number)!, text.get(p.original)!));
  for (const p of older.filter((x) => !clean.includes(x))) {
    const [x, y] = [text.get(p.number)!, text.get(p.original)!];
    console.log(`leak: #${p.number} -> #${p.original} ${namesOther(x, y.number) || namesOther(y, x.number) ? 'names the other' : 'calls itself a duplicate'}`);
  }

  const embed = ollamaEmbedder();
  const vectors = new Map<number, number[]>();
  const need = [...new Set(clean.flatMap((p) => [p.number, p.original]))];
  for (let i = 0; i < need.length; i += 16) {
    const batch = need.slice(i, i + 16);
    (await embed(batch.map((n) => embedText(text.get(n)!.title, text.get(n)!.body)))).forEach((v, j) => vectors.set(batch[j]!, v));
  }
  const passed: { number: number; original: number; candidate: HybridCandidate }[] = [];
  const failed: string[] = [];
  for (const p of clean) {
    const sim = cosine(vectors.get(p.number)!, vectors.get(p.original)!);
    const c = await scorePair(db, text.get(p.number)!, text.get(p.original)!, sim);
    if (c) passed.push({ ...p, candidate: c });
    else failed.push(`#${p.number} -> #${p.original} (cosine ${sim.toFixed(3)})`);
  }
  const counts = {
    marked_all_time: marked.length, with_earlier_original: older.length, dropped_by_leak_check: older.length - clean.length,
    failed_search_thresholds: failed.length, passed: passed.length,
  };
  console.log(counts, failed);
  const dev = passed.slice(0, DEV);
  const chosen = passed.slice(DEV, DEV + TARGET);
  if (chosen.length < MINIMUM) throw new Error(`Set B would hold only ${chosen.length} true duplicates; stopping as agreed`);

  if (process.argv.includes('--pairs-only')) {
    console.log(`dev ${dev.map((d) => d.number).join(', ')}; Set B duplicates (${chosen.length}) ${chosen.map((d) => d.number).join(', ')}`);
    await closePool();
    process.exit(0); // nothing written: the non-duplicates need the full corpus
  }

  // Items seen on the October nights, everything in Set A, and every pair above stay out of the non-duplicates.
  const setA = JSON.parse(readFileSync(join(DOCS, 'eval', 'sets', 'setA.json'), 'utf8')) as { as_of: string; items: { repo: string; number: number; october_cited: number[] }[] };
  const banned = new Set<number>(marked.flatMap((m) => [m.number, ...(m.original ? [m.original] : [])]));
  for (const f of readdirSync(join(DOCS, 'digests'))) for (const m of readFileSync(join(DOCS, 'digests', f), 'utf8').matchAll(/mastra#(\d+)/g)) banned.add(Number(m[1]));
  for (const i of setA.items.filter((x) => x.repo === REPO)) {
    [i.number, ...i.october_cited].forEach((n) => banned.add(n));
    const { rows } = await db.query<{ id: number }>('SELECT id FROM items WHERE repo = $1 AND number = $2', [REPO, i.number]);
    if (rows[0]) for (const c of await findDuplicates(db, rows[0].id, 3, new Date(setA.as_of))) banned.add(c.number);
  }
  const { rows: pool } = await db.query<{ id: number; number: number; title: string; body: string; created_at: Date }>(
    `SELECT id, number, title, body, created_at FROM items
      WHERE repo = $1 AND kind = 'issue' AND state = 'closed' AND raw->>'state_reason' = 'completed' ORDER BY number`,
    [REPO],
  );
  const asText = (r: { number: number; title: string; body: string }): Text => ({ ...r, createdAt: '', closedAt: null });
  const non: { number: number; as_of: string; candidate: HybridCandidate }[] = [];
  const skipped = { banned: 0, no_candidate: 0, leak: 0 };
  for (const r of pool) {
    if (non.length === chosen.length) break;
    if (banned.has(r.number)) { skipped.banned++; continue; }
    const [top] = await findDuplicates(db, r.id, 1, r.created_at);
    if (!top) { skipped.no_candidate++; continue; }
    if (banned.has(top.number)) { skipped.banned++; continue; }
    const { rows: c } = await db.query<{ number: number; title: string; body: string }>('SELECT number, title, body FROM items WHERE repo = $1 AND number = $2', [REPO, top.number]);
    if (leaks(asText(r), asText(c[0]!))) { skipped.leak++; continue; }
    non.push({ number: r.number, as_of: r.created_at.toISOString(), candidate: top });
  }
  if (non.length < chosen.length) console.warn(`only ${non.length} non-duplicates found for ${chosen.length} duplicates`);

  const dupItem = (p: (typeof passed)[number]) => ({ repo: REPO, number: p.number, as_of: text.get(p.number)!.createdAt, original: p.original, candidate: p.candidate });
  const base = `Mastra issues only. True duplicates: issues GitHub shows as closed with reason "duplicate" and linked to an earlier issue; pairs where either item names the other (#number or URL) or calls itself a duplicate are dropped (the bug form's own checkbox line is ignored); pairs below the search thresholds are dropped; lowest numbers first. The original is SUPPLIED as the only candidate, not found by search.`;
  const write = (n: string, o: object) => writeFileSync(join(DOCS, 'eval', 'sets', `${n}.json`), `${JSON.stringify(o, null, 2)}\n`);
  write('dev', { name: 'dev', rule: `${base} The first ${DEV}, for tuning.`, counts, items: dev.map(dupItem) });
  write('setB', {
    name: 'setB',
    rule: `${base} The next ${TARGET} after the dev set, held out. Non-duplicates: as many Mastra issues closed as completed, lowest numbers first, each with its top search candidate only and the same leak check; they come from a later period than most duplicates.`,
    counts, failed_search_thresholds: failed, non_duplicates_skipped: skipped,
    items: [...chosen.map(dupItem), ...non.map((x) => ({ repo: REPO, ...x }))],
  });
  console.log(`dev ${dev.map((d) => d.number).join(', ')}\nset B duplicates (${chosen.length}) ${chosen.map((d) => d.number).join(', ')}\nset B non-duplicates (${non.length}) ${non.map((d) => `${d.number}?${d.candidate.number}`).join(', ')}`, skipped);
} finally {
  await closePool();
}
