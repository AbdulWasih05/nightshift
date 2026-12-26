// Revision 2 (v2c) = revision 1's prompt with same_problem alone deciding. Applies that gate to the stored rev1 answers
// and saves the outcome as label rev2 for Set A and dev. No model calls. Usage: npx tsx scripts/dev/derive-rev2.ts
import 'dotenv/config';
import { closePool, getPool } from '../../packages/core/src/db.ts';
import { createReadClient } from '../../packages/core/src/github/client.ts';
import { compareSide, gateDuplicate } from '../../packages/core/src/triage/compare.ts';
import { githubCandidateReader } from '../../packages/core/src/triage/read-candidate.ts';

const db = getPool();
const read = githubCandidateReader(createReadClient());
try {
  const { rows } = await db.query(`SELECT r.id, r.eval_set, i.repo, i.number, r.original, r.dup_check FROM replay_items r JOIN items i ON i.id = r.item_id WHERE r.label = 'rev1' ORDER BY 2, 3, 4`);
  const total: Record<string, [number, number]> = {};
  for (const r of rows) {
    const t = (total[r.eval_set] ??= [0, 0]);
    t[1]++;
    const gates: string[] = [];
    for (const c of r.dup_check?.checks ?? []) {
      const { title, body } = await read(r.repo, c.number);
      const { still_needs_own_work: _ignored, ...cmp } = c.comparison;
      c.gate = gateDuplicate(compareSide(title, body), cmp);
      gates.push(`#${c.number} ${c.gate}`);
    }
    const dup = gates.some((g) => g.endsWith(' verified'));
    if (dup) t[0]++;
    if (r.dup_check) {
      const hit = r.dup_check.checks.find((c: { gate: string }) => c.gate === 'verified');
      r.dup_check.verified = hit?.number ?? null;
      r.dup_check.gateReason = hit ? 'verified' : (r.dup_check.checks[0]?.gate ?? 'candidate-not-read');
    }
    await db.query(
      `INSERT INTO replay_items (eval_set, label, item_id, as_of, original, fixture, searched, edited_after, input, first, first_raw, final_bucket,
         dup_check, tokens_in, tokens_out, latency_ms, first_tokens_in, first_tokens_out, first_latency_ms, first_reused, compare_prompt_sha)
       SELECT eval_set, 'rev2', item_id, as_of, original, fixture, searched, edited_after, input, first, first_raw,
         CASE WHEN $2::jsonb IS NULL THEN final_bucket WHEN $3 THEN 'DUPLICATE' ELSE 'NEEDS_HUMAN' END,
         $2, tokens_in, tokens_out, latency_ms, first_tokens_in, first_tokens_out, first_latency_ms, first_reused, compare_prompt_sha
         FROM replay_items WHERE id = $1
       ON CONFLICT (eval_set, label, item_id) DO NOTHING`,
      [r.id, r.dup_check ? JSON.stringify(r.dup_check) : null, dup],
    );
    console.log(r.eval_set, r.number, dup ? 'DUPLICATE' : 'not duplicate', gates.join(', '));
  }
  console.log(Object.entries(total).map(([k, [a, b]]) => `${k}: DUPLICATE on ${a} of ${b}`).join('; '));
} finally {
  await closePool();
}
