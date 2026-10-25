// Probe for the night-5 outlier: does an aborted Mastra->Ollama call return at the deadline, and does the
// abandoned generation keep Ollama busy (NUM_PARALLEL=1) so the fallback model waits behind it?
import { mastraGenerate, ModelTimeoutError } from '../../packages/core/src/triage/agent.ts';
import { modelChain } from '../../packages/core/src/triage/models.ts';

const [big, small] = modelChain();
const ps = async () => {
  const r = await fetch('http://localhost:11434/api/ps').then((x) => x.json() as Promise<{ models: { name: string }[] }>);
  return r.models.map((m) => m.name).join(',') || '(none)';
};
const long = 'Write a detailed 3000-word essay on the history of version control systems, with many sections.';

// Warm the big model first so the abort lands during generation, not during load.
let t = Date.now();
await mastraGenerate(big!, 'Answer in one word.', 'Say ok.', AbortSignal.timeout(600_000));
console.log(`warm ${big!.path}: ${((Date.now() - t) / 1000).toFixed(1)}s; loaded: ${await ps()}`);

t = Date.now();
try {
  await mastraGenerate(big!, 'You are verbose.', long, AbortSignal.timeout(5_000));
  console.log(`big returned normally after ${((Date.now() - t) / 1000).toFixed(1)}s (no abort?)`);
} catch (e) {
  console.log(`big threw ${(e as Error).name} after ${((Date.now() - t) / 1000).toFixed(1)}s (deadline 5s)`);
  if (!(e instanceof ModelTimeoutError)) console.log((e as Error).message.slice(0, 200));
}
console.log(`right after abort, loaded: ${await ps()}`);

t = Date.now();
await mastraGenerate(small!, 'Answer in one word.', 'Say ok.', AbortSignal.timeout(600_000));
console.log(`fallback ${small!.path} answered after ${((Date.now() - t) / 1000).toFixed(1)}s; loaded: ${await ps()}`);
