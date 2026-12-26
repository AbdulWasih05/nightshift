// What would v2b give if the gate used same_problem alone? Re-applies the real gate to the stored rev1 answers.
// No model calls. Usage: npx tsx scripts/dev/rescore-rev1.ts
import 'dotenv/config';
import { closePool, getPool } from '../../packages/core/src/db.ts';
import { createReadClient } from '../../packages/core/src/github/client.ts';
import { compareSide, gateDuplicate } from '../../packages/core/src/triage/compare.ts';
import { githubCandidateReader } from '../../packages/core/src/triage/read-candidate.ts';

const db = getPool();
const read = githubCandidateReader(createReadClient());
try {
  const { rows } = await db.query(`SELECT r.eval_set, i.repo, i.number, r.original, r.dup_check FROM replay_items r JOIN items i ON i.id = r.item_id WHERE r.label = 'rev1' ORDER BY 1, 2, 3`);
  const total: Record<string, [number, number]> = {};
  for (const r of rows) {
    const t = (total[r.eval_set] ??= [0, 0]);
    t[1]++;
    const gates: string[] = [];
    for (const c of r.dup_check?.checks ?? []) {
      const { title, body } = await read(r.repo, c.number);
      const { still_needs_own_work: _ignored, ...cmp } = c.comparison;
      gates.push(`#${c.number} ${gateDuplicate(compareSide(title, body), cmp)}`);
    }
    const dup = gates.some((g) => g.endsWith(' verified'));
    if (dup) t[0]++;
    console.log(r.eval_set, r.number, dup ? 'DUPLICATE' : 'not duplicate', gates.join(', '));
  }
  console.log(Object.entries(total).map(([k, [a, b]]) => `${k}: DUPLICATE on ${a} of ${b}`).join('; '));
} finally {
  await closePool();
}
