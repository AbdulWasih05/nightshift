// Traces ONE item through the real flow (runItemFlow -> Mastra -> Ollama) and prints every span the SDK sends, with
// its origin, so a model call reported by two sources is visible. The item comes from GitHub (read-only client) and
// the candidate list is a fixture: what night 7 cited. A tracing check, not an eval result.
// Usage: npx tsx scripts/dev/trace-one.ts [v1|v2]
import 'dotenv/config';
// Same module instance telemetry.ts uses; pnpm keeps @sentry/node out of the root node_modules.
// @ts-expect-error deep file import has no type declarations
import * as Sentry from '../../packages/core/node_modules/@sentry/node/build/esm/index.js';
import { createReadClient } from '../../packages/core/src/github/client.ts';
import { flushTelemetry, initTelemetry } from '../../packages/core/src/telemetry.ts';
import { runItemFlow } from '../../packages/core/src/triage/flow.ts';
import { modelChain } from '../../packages/core/src/triage/models.ts';
import { githubCandidateReader } from '../../packages/core/src/triage/read-candidate.ts';

const [owner, repo] = ['mastra-ai', 'mastra'];
const NUMBER = 27904;
const CITED = 24915;
const version = process.argv[2] ?? 'v2';

if (!initTelemetry('trace-one', { release: `nightshift@${version}`, environment: 'replay', replay: true })) throw new Error('SENTRY_DSN is not set');
Sentry.getClient().on('beforeEnvelope', (env: [unknown, [{ type: string }, Record<string, any>][]]) => {
  for (const [h, body] of env[1]) {
    // SDK 11 streams spans: each envelope item holds a list of finished spans.
    if (h.type !== 'span') {
      console.log('SENT', h.type, JSON.stringify(body).slice(0, 600));
      continue;
    }
    for (const sp of body.items ?? []) {
      const attrs = Object.entries(sp.attributes ?? {}).map(([k, v]) => [k, (v as { value?: unknown })?.value ?? v]);
      const shown = attrs.filter(([k]) => !String(k).startsWith('sentry.') || k === 'sentry.origin' || k === 'sentry.op');
      const secs = (sp.end_timestamp - sp.start_timestamp).toFixed(1);
      console.log('SENT span', sp.span_id, 'parent', sp.parent_span_id ?? '-', 'trace', sp.trace_id, `${secs}s`, '|', sp.name, '|', JSON.stringify(Object.fromEntries(shown)));
    }
  }
});

const gh = createReadClient();
const [{ data: pr }, { data: cand }] = await Promise.all([
  gh.pulls.get({ owner, repo, pull_number: NUMBER }),
  gh.issues.get({ owner, repo, issue_number: CITED }),
]);
const { run } = await runItemFlow(
  {
    repo: `${owner}/${repo}`, number: NUMBER, kind: 'pr', title: pr.title, body: pr.body ?? '', author: pr.user.login, author_association: pr.author_association,
    author_account_age_days: null, author_prior_merged: null, additions: pr.additions, deletions: pr.deletions, files_changed: pr.changed_files,
    has_tests: true, ci_status: null, draft: false, labels: [],
  },
  async () => [
    { number: CITED, title: cand.title, similarity: null, why: 'cited on night 7 (fixture)', source: 'keyword', vectorSim: null, keywordRank: null, sharedTerms: [] },
  ],
  { promptVersion: version, nightId: null, models: modelChain().slice(0, 1), readCandidate: githubCandidateReader(gh), evalSet: 'trace-check' },
);
console.log('RESULT', run.modelPath, run.output.bucket, `${run.tokensIn}/${run.tokensOut} tok ${run.latencyMs}ms`, run.output.reason);
console.log('DUP CHECK', JSON.stringify(run.dupCheck, null, 1));
await flushTelemetry();
