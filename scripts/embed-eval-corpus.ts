// Embeds what the duplicate eval can use, in small batches: every issue, and PRs created up to the October night
// (only Set A searches PRs, as of then). Later PRs can never be a candidate, so they are skipped. Resumable.
import 'dotenv/config';
import { closePool, getPool } from '../packages/core/src/db.ts';
import { embedPending } from '../packages/core/src/embed.ts';

const db = getPool();
try {
  for (let total = 0; ; ) {
    const { rows } = await db.query<{ id: number }>(
      `SELECT i.id FROM items i LEFT JOIN embeddings e ON e.item_id = i.id
        WHERE e.item_id IS NULL AND (i.kind = 'issue' OR i.created_at <= '2026-10-23T20:30:00Z') ORDER BY i.id LIMIT 320`,
    );
    if (rows.length === 0) break;
    const n = await embedPending(db, { repos: ['mastra-ai/mastra', 'temporalio/temporal'], itemIds: rows.map((r) => r.id) });
    if (n === 0) throw new Error(`${rows.length} items could not be embedded`);
    total += n;
    console.log(`${new Date().toISOString()} +${n} (${total})`);
  }
  console.log('embedded: eval corpus complete');
} finally {
  await closePool();
}
