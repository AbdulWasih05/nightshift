// Duplicate eval. Replays a committed list through the shipped flow (runItemFlow), searching as of the list's date,
// and stores every row in replay_items. Never posts; GitHub access is the GET-only client.
//   npx tsx scripts/replay.ts search setA                      candidates only, no language model
//   npx tsx scripts/replay.ts run setA baseline                first call + comparison
//   npx tsx scripts/replay.ts run setA rev1 --from baseline    comparison only, reusing the stored first verdicts
//   npx tsx scripts/replay.ts v1 setA 27904 27805              v1 alone, for traces and the alert; not stored
//   npx tsx scripts/replay.ts compare below-threshold      comparison call only, no first verdict
//   npx tsx scripts/replay.ts report setA baseline [rev1]      docs/eval/v2-setA.md, from the database
import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';
import { fetchPrDetails, fetchPriorMerged, upsertItem } from '../packages/core/src/collector.ts';
import { closePool, getPool } from '../packages/core/src/db.ts';
import { findDuplicates, type HybridCandidate } from '../packages/core/src/duplicates.ts';
import { embedPending } from '../packages/core/src/embed.ts';
import { createReadClient, type GitHub } from '../packages/core/src/github/client.ts';
import { daysBetween, mapIssue, type GhIssue } from '../packages/core/src/github/map.ts';
import { flushTelemetry, initTelemetry, traceTool, traceTriageItem, annotateActiveSpan } from '../packages/core/src/telemetry.ts';
import { askChain, loadPrompt, promptFlow, type TriageRun } from '../packages/core/src/triage/agent.ts';
import { outcomeAttributes, runItemFlow } from '../packages/core/src/triage/flow.ts';
import { compareSide, CONTEXT_NEAR_FULL, contradicts, gateDuplicate, parseCompareOutput, quoteInBoth, renderCompareMessage } from '../packages/core/src/triage/compare.ts';
import type { ItemRow, TriageInput } from '../packages/core/src/triage/input.ts';
import { modelChain } from '../packages/core/src/triage/models.ts';
import { githubCandidateReader } from '../packages/core/src/triage/read-candidate.ts';
import { verifyDuplicate, type DupCheck } from '../packages/core/src/triage/verify.ts';

interface SetItem { repo: string; number: number; as_of?: string; original?: number; october_cited?: number[]; candidate?: HybridCandidate }
interface EvalSet { name: string; rule: string; as_of?: string; items: SetItem[] }
interface Prepared { entry: SetItem; id: number; row: ItemRow; asOf: Date; candidates: HybridCandidate[]; searched: number[]; fixture: boolean; editedAfter: number[] }

const ROOT = join(import.meta.dirname, '..');
const loadSet = (name: string): EvalSet => {
  if (!/^[A-Za-z0-9-]+$/.test(name)) throw new Error(`bad set name ${name}`);
  return JSON.parse(readFileSync(join(ROOT, 'docs', 'eval', 'sets', `${name}.json`), 'utf8')) as EvalSet;
};

/** Current text, but labels and account age as they were at `asOf`: later labels ("duplicate") would leak the answer. */
async function ingest(gh: GitHub, db: pg.Pool, e: SetItem, asOf: Date): Promise<{ id: number; row: ItemRow }> {
  const [owner, repo] = e.repo.split('/') as [string, string];
  const at = { owner, repo, issue_number: e.number };
  const { data } = await gh.issues.get(at);
  const issue = data as unknown as GhIssue;
  const labels = new Set<string>();
  const events = await gh.paginate(gh.issues.listEvents, { ...at, per_page: 100 });
  for (const ev of events as { event: string; created_at: string; label?: { name: string } }[]) {
    if (Date.parse(ev.created_at) > asOf.getTime() || !ev.label) continue;
    if (ev.event === 'labeled') labels.add(ev.label.name);
    if (ev.event === 'unlabeled') labels.delete(ev.label.name);
  }
  const login = issue.user?.login ?? 'ghost';
  const bot = login === 'ghost' || login.endsWith('[bot]');
  const age = bot ? null : daysBetween((await gh.users.getByUsername({ username: login })).data.created_at, asOf);
  const pr = issue.pull_request ? await fetchPrDetails(gh, owner, repo, e.number) : null;
  const item = mapIssue(e.repo, issue, pr, { accountAgeDays: age, priorMerged: await fetchPriorMerged(gh, e.repo, login, issue.created_at) });
  await upsertItem(db, { ...item, labels: [...labels] }, null);
  const { rows } = await db.query<ItemRow & { id: number }>(
    `SELECT id, repo, number, kind, title, body, author, author_association, author_account_age_days, author_prior_merged,
            additions, deletions, files_changed, has_tests, ci_status, draft, labels FROM items WHERE repo = $1 AND number = $2`,
    [e.repo, e.number],
  );
  const { id, ...row } = rows[0]!;
  return { id, row };
}

/** GraphQL only (REST has no edit time). A read, through the gh CLI, because our REST client refuses every POST. */
function lastEdited(repo: string, numbers: number[]): Map<number, string | null> {
  const [owner, name] = repo.split('/');
  const parts = numbers.map((n) => `i${n}: issueOrPullRequest(number: ${n}) { ... on Issue { lastEditedAt } ... on PullRequest { lastEditedAt } }`);
  const query = `{ repository(owner: "${owner}", name: "${name}") { ${parts.join(' ')} } }`;
  const { GITHUB_TOKEN: _t, ...env } = process.env;
  const out = JSON.parse(execFileSync('gh', ['api', 'graphql', '-f', `query=${query}`], { encoding: 'utf8', env }));
  return new Map(numbers.map((n) => [n, out.data.repository[`i${n}`]?.lastEditedAt ?? null]));
}

async function prepare(gh: GitHub, db: pg.Pool, set: EvalSet, e: SetItem): Promise<Prepared> {
  const asOf = new Date(e.as_of ?? set.as_of!);
  const { id, row } = await ingest(gh, db, e, asOf);
  if (e.candidate) {
    // Set B: the committed list supplies the only candidate; search is measured separately.
    const edits = lastEdited(e.repo, [e.number, e.candidate.number]);
    const editedAfter = [...edits].filter(([, t]) => t !== null && Date.parse(t) > asOf.getTime()).map(([n]) => n);
    return { entry: e, id, row, asOf, candidates: [e.candidate], searched: [], fixture: false, editedAfter };
  }
  await embedPending(db, { repos: [e.repo], itemIds: [id] });
  let candidates = await findDuplicates(db, id, 3, asOf);
  const searched = candidates.map((c) => c.number);
  const cited = e.october_cited ?? [];
  const fixture = cited.length > 0 && !cited.some((n) => searched.includes(n));
  if (fixture) {
    const { rows } = await db.query<{ number: number; title: string }>('SELECT number, title FROM items WHERE repo = $1 AND number = ANY($2::int[])', [e.repo, cited]);
    if (rows.length !== cited.length) throw new Error(`${e.repo}#${e.number}: October candidate missing from the corpus (${cited.join(', ')})`);
    candidates = cited.map((n) => ({
      number: n, title: rows.find((r) => r.number === n)!.title, similarity: null, why: 'cited on night 7',
      source: 'keyword' as const, vectorSim: null, keywordRank: null, sharedTerms: [],
    }));
  }
  const edits = lastEdited(e.repo, [e.number, ...candidates.map((c) => c.number)]);
  const editedAfter = [...edits].filter(([, t]) => t !== null && Date.parse(t) > asOf.getTime()).map(([n]) => n);
  return { entry: e, id, row, asOf, candidates, searched, fixture, editedAfter };
}

const [mode, setName, ...rest] = process.argv.slice(2);
if (!mode || !setName) throw new Error('usage: replay.ts search|run|v1|report <set> ...');
const set = loadSet(setName);
const db = getPool();
// Local model only, no fallback: every row in a report must come from the same weights.
const models = modelChain().slice(0, 1);

async function search(gh: GitHub): Promise<void> {
  for (const e of set.items) {
    const p = await prepare(gh, db, set, e);
    const found = e.original === undefined ? '' : p.searched.includes(e.original) ? ` original #${e.original} FOUND` : ` original #${e.original} missed`;
    console.log(`${e.repo}#${e.number} searched [${p.searched.join(', ')}]${found}${p.fixture ? ` FIXTURE [${e.october_cited!.join(', ')}]` : ''}${p.editedAfter.length ? ` edited later: ${p.editedAfter.join(', ')}` : ''}`);
  }
}

async function run(gh: GitHub, label: string, version: string, from: string | null): Promise<void> {
  const compare = promptFlow(version).compare!;
  const sha = createHash('sha256').update(loadPrompt(compare)).digest('hex').slice(0, 12);
  const other = await db.query('SELECT 1 FROM replay_items WHERE eval_set = $1 AND label = $2 AND compare_prompt_sha <> $3 LIMIT 1', [set.name, label, sha]);
  if (other.rowCount) throw new Error(`label ${label} already holds rows from a different comparison prompt; use a new label`);
  const readCandidate = githubCandidateReader(gh);
  for (const e of set.items) {
    const done = await db.query('SELECT 1 FROM replay_items r JOIN items i ON i.id = r.item_id WHERE r.eval_set = $1 AND r.label = $2 AND i.repo = $3 AND i.number = $4', [set.name, label, e.repo, e.number]);
    if (done.rowCount) continue;
    let p: Omit<Prepared, 'row' | 'candidates' | 'entry'>;
    let result: TriageRun;
    let input: TriageInput;
    if (from) {
      const { rows } = await db.query(
        `SELECT r.*, i.body, i.id AS iid FROM replay_items r JOIN items i ON i.id = r.item_id WHERE r.eval_set = $1 AND r.label = $2 AND i.repo = $3 AND i.number = $4`,
        [set.name, from, e.repo, e.number],
      );
      const r = rows[0];
      if (!r) throw new Error(`${e.repo}#${e.number} has no row in ${from}`);
      input = r.input as TriageInput;
      p = { id: r.item_id, asOf: r.as_of, searched: r.searched, fixture: r.fixture, editedAfter: r.edited_after };
      const first: TriageRun = {
        output: r.first, parseOk: true, rawOutput: r.first_raw, modelPath: models[0]!.path,
        tokensIn: r.first_tokens_in, tokensOut: r.first_tokens_out, latencyMs: r.first_latency_ms, failures: [],
      };
      result = await traceTriageItem({ repo: e.repo, number: e.number, kind: input.type, promptVersion: version, nightId: null, evalSet: `${set.name}/${label}` }, async () => {
        const v = await verifyDuplicate(first, { input, body: r.body }, { promptVersion: version, models, readCandidate, comparePrompt: compare });
        annotateActiveSpan(outcomeAttributes(first, v, input.top_duplicates.length));
        return v;
      });
    } else {
      const full = await prepare(gh, db, set, e);
      p = full;
      const flow = await runItemFlow(full.row, async () => full.candidates, { promptVersion: version, nightId: null, models, readCandidate, evalSet: `${set.name}/${label}` });
      result = flow.run;
      input = flow.input;
      if (result.modelPath === 'none') throw new Error(`no model answered: ${JSON.stringify(result.failures)}`);
    }
    const d: DupCheck | undefined = result.dupCheck;
    await db.query(
      `INSERT INTO replay_items (eval_set, label, item_id, as_of, original, fixture, searched, edited_after, input, first, first_raw, final_bucket,
         dup_check, tokens_in, tokens_out, latency_ms, first_tokens_in, first_tokens_out, first_latency_ms, first_reused, compare_prompt_sha)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
      [
        set.name, label, p.id, p.asOf, e.original ?? null, p.fixture, p.searched, p.editedAfter, JSON.stringify(input),
        JSON.stringify(d?.first ?? result.output), result.rawOutput, result.output.bucket, d ? JSON.stringify(d) : null,
        result.tokensIn, result.tokensOut, result.latencyMs, d?.firstCost.tokensIn ?? result.tokensIn, d?.firstCost.tokensOut ?? result.tokensOut,
        d?.firstCost.latencyMs ?? result.latencyMs, from !== null, sha,
      ],
    );
    console.log(`${e.repo}#${e.number} v1 ${d?.first.bucket ?? result.output.bucket} -> v2 ${result.output.bucket} [${d?.gateReason ?? 'no check'}] ${(result.latencyMs / 1000).toFixed(0)}s ${result.tokensIn}/${result.tokensOut}${p.fixture ? ' fixture' : ''}`);
    await flushTelemetry();
  }
}

async function v1Only(gh: GitHub, numbers: number[]): Promise<void> {
  for (const n of numbers) {
    const e = set.items.find((i) => i.number === n);
    if (!e) throw new Error(`#${n} is not in ${set.name}`);
    const p = await prepare(gh, db, set, e);
    const { run: r } = await runItemFlow(p.row, async () => p.candidates, { promptVersion: 'v1', nightId: null, models, evalSet: `${set.name}/v1-demo` });
    console.log(`${e.repo}#${n} v1 ${r.output.bucket} ${(r.latencyMs / 1000).toFixed(0)}s ${r.tokensIn}/${r.tokensOut}`);
    await flushTelemetry();
  }
}

/** Set B duplicates whose text is (nearly) the original's. Decided before any run; see DECISIONS.md, 2026-12-26 05:17. */
const COPIES = new Set([10437, 10521, 10616, 10618, 10622, 10624, 14149, 14463]);

/** The second call alone, on known duplicates. Stored with first = NOT_RUN so it can never be read as a v1 verdict. */
async function compareOnly(gh: GitHub): Promise<void> {
  const version = 'v2c';
  const flow = promptFlow(version);
  const system = loadPrompt(flow.compare!);
  const sha = createHash('sha256').update(system).digest('hex').slice(0, 12);
  const read = githubCandidateReader(gh);
  for (const e of set.items) {
    const done = await db.query('SELECT 1 FROM replay_items r JOIN items i ON i.id = r.item_id WHERE r.eval_set = $1 AND i.repo = $2 AND i.number = $3', [set.name, e.repo, e.number]);
    if (done.rowCount) continue;
    const [owner, repo] = e.repo.split('/') as [string, string];
    const { data } = await gh.issues.get({ owner, repo, issue_number: e.number });
    const item = mapIssue(e.repo, data as unknown as GhIssue, null, { accountAgeDays: null, priorMerged: null });
    await upsertItem(db, item, null, { corpusOnly: true });
    const id = (await db.query<{ id: number }>('SELECT id FROM items WHERE repo = $1 AND number = $2', [e.repo, e.number])).rows[0]!.id;
    const started = Date.now();
    const row = await traceTriageItem({ repo: e.repo, number: e.number, kind: 'issue', promptVersion: version, nightId: null, evalSet: set.name }, async () => {
      const c = await traceTool('read_candidate', { repo: e.repo, number: e.original }, () => read(e.repo, e.original!));
      const [mine, theirs] = [compareSide(item.title, item.body), compareSide(c.title, c.body)];
      const a = await askChain(system, renderCompareMessage(mine, theirs), 'compare-needs-work', { promptVersion: version, models });
      if (!a.result) throw new Error(`no model answered: ${JSON.stringify(a.failures)}`);
      const cmp = parseCompareOutput(a.result.text, 'compare-needs-work');
      const gate = gateDuplicate(theirs, cmp, flow.needsWorkDecides);
      const yn = (v: boolean | undefined) => (v === undefined ? 'none' : v ? 'yes' : 'no');
      annotateActiveSpan({ 'nightshift.candidate_read': 'yes', 'nightshift.gate_reason': gate, 'nightshift.own_work': yn(cmp?.still_needs_own_work), 'nightshift.same_problem': yn(cmp?.same_problem), 'nightshift.contradiction': contradicts(cmp) ? 'yes' : 'no' });
      return { a, cmp, gate, mine, theirs };
    });
    const ms = Date.now() - started;
    const check = {
      number: e.original, read: true, itemTruncated: row.mine.truncated, candidateTruncated: row.theirs.truncated,
      contextNearFull: (row.a.result!.tokensIn ?? 0) + (row.a.result!.tokensOut ?? 0) >= CONTEXT_NEAR_FULL,
      quoteInBoth: row.cmp !== null && quoteInBoth(row.mine, row.theirs, row.cmp), comparison: row.cmp, rawComparison: row.a.result!.text,
      modelPath: row.a.modelPath, tokensIn: row.a.result!.tokensIn, tokensOut: row.a.result!.tokensOut, latencyMs: ms, gate: row.gate,
    };
    const kept = row.gate === 'verified';
    await db.query(
      `INSERT INTO replay_items (eval_set, label, item_id, as_of, original, fixture, searched, edited_after, input, first, final_bucket, dup_check,
         tokens_in, tokens_out, latency_ms, first_latency_ms, first_reused, compare_prompt_sha)
       VALUES ($1, 'compare-only', $2, now(), $3, true, '{}', '{}', '{}', '{"bucket":"NOT_RUN"}', $4, $5, $6, $7, $8, 0, false, $9)`,
      [set.name, id, e.original, kept ? 'DUPLICATE' : 'NEEDS_HUMAN', JSON.stringify({ cited: [e.original], checks: [check], verified: kept ? e.original : null, gateReason: row.gate }), check.tokensIn, check.tokensOut, ms, sha],
    );
    console.log(`#${e.number} -> #${e.original} ${row.gate} (same_problem ${row.cmp?.same_problem}, own work ${row.cmp?.still_needs_own_work}) ${(ms / 1000).toFixed(0)}s`);
    await flushTelemetry();
  }
  const { rows } = await db.query(`SELECT i.number, r.original, r.dup_check, r.latency_ms, r.tokens_in, r.tokens_out FROM replay_items r JOIN items i ON i.id = r.item_id WHERE r.eval_set = $1 ORDER BY i.number`, [set.name]);
  const checks = rows.map((r) => r.dup_check.checks[0] as DupCheck['checks'][number]);
  const cos = new Map(set.items.map((i) => [i.number, (i as unknown as { cosine: number }).cosine]));
  const o = [
    `# Duplicate eval: ${set.name}`, '', 'Generated by `npx tsx scripts/replay.ts compare below-threshold` from `replay_items`. Do not edit by hand.', '', set.rule, '',
    `- Recognised and verified by the gate: ${checks.filter((c) => c.gate === 'verified').length} of ${rows.length} (list: ${set.items.length})`,
    `- Said "same problem", before the quote check: ${checks.filter((c) => c.comparison?.same_problem).length} of ${rows.length}`,
    `- Contradictions: ${checks.filter((c) => contradicts(c.comparison)).length} of ${rows.length}`,
    `- Median time ${((median(rows.map((r) => r.latency_ms)) ?? 0) / 1000).toFixed(0)} s, median tokens ${Math.round(median(rows.map((r) => (r.tokens_in ?? 0) + (r.tokens_out ?? 0))) ?? 0)} (comparison call only)`,
    `- A body was truncated in ${checks.filter((c) => c.itemTruncated || c.candidateTruncated).length}; context nearly full in ${checks.filter((c) => c.contextNearFull).length}`, '',
    '| Pair | Cosine | Gate | Own work / same problem | Model\'s stated difference |', '|---|---|---|---|---|',
    ...rows.map((r, i) => `| #${r.number} -> #${r.original} | ${cos.get(r.number)} | ${checks[i]!.gate} | ${checks[i]!.comparison?.still_needs_own_work ? 'yes' : 'no'} / ${checks[i]!.comparison?.same_problem ? 'yes' : 'no'} | ${(checks[i]!.comparison?.key_difference ?? '-').replace(/[|\n]/g, ' ')} |`),
  ];
  writeFileSync(join(ROOT, 'docs', 'eval', `v2-${set.name}.md`), `${o.join('\n')}\n`);
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? null : s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};

async function report(labels: string[]): Promise<void> {
  const o = [`# Duplicate eval: ${set.name}`, '', 'Generated by `npx tsx scripts/replay.ts report` from `replay_items`. Do not edit by hand.', '', set.rule, ''];
  for (const label of labels) {
    const { rows } = await db.query(`SELECT r.*, i.repo, i.number FROM replay_items r JOIN items i ON i.id = r.item_id WHERE r.eval_set = $1 AND r.label = $2 ORDER BY i.repo, i.number`, [set.name, label]);
    const dup = rows.filter((r) => r.original !== null);
    const non = rows.filter((r) => r.original === null);
    const says = (r: (typeof rows)[number], k: 'v1' | 'v2') => (k === 'v1' ? r.first.bucket : r.final_bucket) === 'DUPLICATE';
    // v1 is credited if it cites the original at all; v2 only if the original is the item it verified.
    const caught = (r: (typeof rows)[number], k: 'v1' | 'v2') => says(r, k) && (k === 'v1' ? r.dup_check.cited.includes(r.original) : r.dup_check.verified === r.original);
    const n = (rs: typeof rows, f: (r: (typeof rows)[number]) => boolean) => `${rs.filter(f).length}/${rs.length}`;
    const lat = (k: string) => `${((median(rows.map((r) => r[k])) ?? 0) / 1000).toFixed(0)} s`;
    const tok = (a: string, b: string) => `${Math.round(median(rows.map((r) => (r[a] ?? 0) + (r[b] ?? 0))) ?? 0)}`;
    const checks = rows.flatMap((r) => (r.dup_check?.checks ?? []) as DupCheck['checks']);
    o.push(`## ${label} (${rows.length} of ${set.items.length} items, comparison prompt ${rows[0]?.compare_prompt_sha ?? '-'})`, '');
    o.push('| | v1 (first call) | v2 |', '|---|---|---|');
    o.push(`| False duplicate claims | ${n(non, (r) => says(r, 'v1'))} | ${n(non, (r) => says(r, 'v2'))} |`);
    const supplied = set.items.some((i) => i.candidate);
    if (supplied) o.push('| Candidates | supplied | supplied |');
    if (dup.length) {
      o.push(`| True duplicates caught | ${n(dup, (r) => caught(r, 'v1'))} | ${n(dup, (r) => caught(r, 'v2'))} |`);
      if (set.name === 'setB') {
        const [copies, reworded] = [dup.filter((r) => COPIES.has(r.number)), dup.filter((r) => !COPIES.has(r.number))];
        o.push(`| ... copies of the original's text | ${n(copies, (r) => caught(r, 'v1'))} | ${n(copies, (r) => caught(r, 'v2'))} |`);
        o.push(`| ... reworded | ${n(reworded, (r) => caught(r, 'v1'))} | ${n(reworded, (r) => caught(r, 'v2'))} |`);
      }
      const missed = n(dup, (r) => !r.searched.includes(r.original));
      if (!supplied) o.push(`| Original missing from search | ${missed} | ${missed} |`);
    }
    o.push(`| Median latency per item | ${lat('first_latency_ms')} | ${lat('latency_ms')} |`, `| Median tokens per item (in + out) | ${tok('first_tokens_in', 'first_tokens_out')} | ${tok('tokens_in', 'tokens_out')} |`, '');
    o.push(`- Candidate list from a fixture, because search no longer offers October's: ${rows.filter((r) => r.fixture).length}`);
    o.push(`- Items where the item or a candidate was edited after the as-of date: ${rows.filter((r) => r.edited_after.length).length}`);
    o.push(`- Candidate reads: ${checks.filter((c) => c.read).length} ok, ${checks.filter((c) => !c.read).length} failed; a body was truncated in ${checks.filter((c) => c.itemTruncated || c.candidateTruncated).length}; context nearly full in ${checks.filter((c) => c.contextNearFull).length}; quote present in both bodies in ${checks.filter((c) => c.quoteInBoth).length}`);
    if (label === 'rev2' && set.name !== 'setB') o.push('- Derived: revision 1\'s stored answers, judged by revision 2\'s gate. The prompt is identical, so no model was rerun.');
    if (rows.some((r) => r.first_reused)) o.push('- First verdicts reused from an earlier label; only the comparison was rerun, so v2 latency adds two separate measurements.');
    const asked = checks.filter((c) => c.comparison?.still_needs_own_work !== undefined);
    if (asked.length) o.push(`- Contradictions ("needs its own work" and "same problem" both yes or both no): ${asked.filter((c) => contradicts(c.comparison)).length} of ${asked.length} comparisons`);
    o.push('', '| Item | Truth | v1 | v2 | Gate | Candidates checked | Own work / same problem | Model\'s stated difference |', '|---|---|---|---|---|---|---|---|');
    for (const r of rows) {
      const cs = (r.dup_check?.checks ?? []) as DupCheck['checks'];
      const diff = (cs.at(-1)?.comparison?.key_difference ?? '').replace(/[|\n]/g, ' ');
      o.push(`| ${r.repo}#${r.number}${r.fixture ? ' (fixture)' : ''}${r.edited_after.length ? ' (edited)' : ''} | ${r.original === null ? 'not a duplicate' : `duplicate of #${r.original}${COPIES.has(r.number) ? ' (copy)' : ''}`} | ${r.first.bucket} | ${r.final_bucket} | ${r.dup_check?.gateReason ?? '-'} | ${cs.map((c) => `#${c.number}: ${c.gate}`).join(', ') || '-'} | ${cs.map((c) => (c.comparison?.still_needs_own_work === undefined ? '-' : `${c.comparison.still_needs_own_work ? 'yes' : 'no'} / ${c.comparison.same_problem ? 'yes' : 'no'}${contradicts(c.comparison) ? ' (contradicts)' : ''}`)).join(', ') || '-'} | ${diff || '-'} |`);
    }
    o.push('');
  }
  const file = join(ROOT, 'docs', 'eval', `v2-${set.name}.md`);
  writeFileSync(file, `${o.join('\n')}\n`);
  console.log(file);
}

try {
  if (mode === 'report') await report(rest.length ? rest : ['baseline']);
  else {
    const gh = createReadClient();
    const i = rest.indexOf('--from');
    const from = i >= 0 ? rest[i + 1]! : null;
    const v = rest.indexOf('--version');
    const version = v >= 0 ? rest[v + 1]! : 'v2';
    if (mode !== 'search') initTelemetry('replay', { release: `nightshift@${mode === 'v1' ? 'v1' : mode === 'compare' ? 'v2c' : version}`, environment: 'replay', replay: true });
    if (mode === 'search') await search(gh);
    else if (mode === 'run') await run(gh, rest[0] ?? 'baseline', version, from);
    else if (mode === 'v1') await v1Only(gh, rest.map(Number));
    else if (mode === 'compare') await compareOnly(gh);
    else throw new Error(`unknown mode ${mode}`);
  }
} finally {
  await flushTelemetry();
  await closePool();
}
