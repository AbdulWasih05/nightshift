// Triage a set of pending items with per-item isolation. Used by the CLI and the nightly workflow.
// No single item, Ollama hiccup or DB blip ends the run: duplicate search failing means "no candidates",
// a failed save is retried once and then recorded, and every item is accounted for in the result.
import type pg from 'pg';
import { findDuplicates } from '../duplicates.ts';
import { embedPending } from '../embed.ts';
import { createReadClient } from '../github/client.ts';
import { ModelHealth, ModelsUnavailableError, promptFlow, type TriageOptions, type TriageRun } from './agent.ts';
import { runItemFlow } from './flow.ts';
import { githubCandidateReader, type ReadCandidateFn } from './read-candidate.ts';
import type { HybridCandidate } from '../duplicates.ts';
import { saveTriage, type PendingItem } from './store.ts';

export interface BatchItemResult {
  item: PendingItem;
  run: TriageRun | null;
  duplicates: HybridCandidate[];
  triageId: number | null;
  error?: string;
}

export interface BatchOptions extends TriageOptions {
  nightId: number | null;
  repos: string[];
  /** The nightly workflow embeds in its own activity first. */
  skipEmbed?: boolean;
  /** Stop between items when aborted (Temporal activity cancellation after a heartbeat timeout). */
  signal?: AbortSignal;
  /** v2 only; defaults to the read-only GitHub client. */
  readCandidate?: ReadCandidateFn;
  onItem?: (r: BatchItemResult) => void;
}

export async function triageBatch(db: pg.Pool, items: PendingItem[], opts: BatchOptions): Promise<BatchItemResult[]> {
  if (!opts.skipEmbed) {
    try {
      await embedPending(db, { repos: opts.repos });
    } catch (err) {
      console.warn(`[triage] embedding failed, duplicate search will be weaker this run: ${(err as Error).message}`);
    }
  }

  const health = opts.health ?? new ModelHealth();
  const readCandidate = opts.readCandidate ?? (promptFlow(opts.promptVersion).compare ? githubCandidateReader(createReadClient()) : undefined);
  const results: BatchItemResult[] = [];
  for (const item of items) {
    if (opts.signal?.aborted) break; // a newer attempt owns this chunk now
    const result: BatchItemResult = { item, run: null, duplicates: [], triageId: null };
    try {
      const flow = await runItemFlow(item, () => findDuplicates(db, item.id), { ...opts, health, readCandidate });
      result.duplicates = flow.duplicates;
      result.run = flow.run;
      const input = flow.input;
      // No model answered: an outage, not a verdict. Do not store a fake NEEDS_HUMAN; stop the batch so the
      // caller (Temporal retry with backoff, or the CLI) can wait for Ollama and resume at this item.
      if (result.run.modelPath === 'none') throw new ModelsUnavailableError(result.run.failures);
      const save = () => saveTriage(db, { itemId: item.id, nightId: opts.nightId, promptVersion: opts.promptVersion, input, run: result.run! });
      try {
        result.triageId = await save();
      } catch {
        result.triageId = await save(); // one retry covers a pool reconnect after DB restart / laptop sleep
      }
    } catch (err) {
      if (err instanceof ModelsUnavailableError) throw err;
      result.error = (err as Error).message.slice(0, 1000);
      try {
        await db.query(
          'INSERT INTO collect_errors (repo, number, night_id, stage, error) VALUES ($1, $2, $3, $4, $5)',
          [item.repo, item.number, opts.nightId, 'triage', result.error],
        );
      } catch {
        // DB is down; the item stays pending (no triage row) and is picked up by the next run.
      }
    }
    opts.onItem?.(result);
    results.push(result);
  }
  return results;
}
