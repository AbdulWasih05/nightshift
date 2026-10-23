# Partner categories plan (2026-10-24)

Made by a Plan agent in session cji, from the repo and the partner docs. Wasih approved it on 2026-10-24:

- **Build:** Mastra, Sentry, TabPFN.
- **Skip:** ElevenLabs (build it only if everything else is done by Sun 12:00 GST).
- **Night 7 (tonight)** runs the current code, plus the Sentry-found timeout fix if the trace confirms it.
- **New triage code lands for night 8** (Sun afternoon), after a run on the own repo.

Rules:
- No builds or tests while a night runs.
- Deploy the worker only between nights.

## Category text (verbatim, challenge page)
- **Mastra:** "Orchestrate an agent over open models, add memory and tools to a chat agent, or build a workflow that triages GitHub issues."
- **TabPFN:** "Use TabPFN, Prior Labs' tabular foundation model, to forecast, predict, classify, or spot anomalies". The page adds that Prior Labs "favors projects that use TabPFN inside a wider prediction agent".
- **Sentry:** "Show your agent's work: how it's set up, how it performs (latency, tokens, cost), what you found, and how you debugged it." Also: "Include traces or screenshots in your write-up."

## Facts found while planning
1. **Ollama will not accept native tool calls for gemma3:4b.** Its local template has no `.Tools` section, so the code calls the tools and the model only classifies.
2. **`p_merge` is always null.** `batch.ts` calls `buildTriageInput` without the third argument, and `triage.v1.md` never mentions it. TabPFN feeds the digest only, never the model (keeps the v1→v2 eval clean).
3. **Corpus rows (`corpusOnly`) have no diff stats, account age or prior-merged count.** TabPFN features must come only from columns that exist for every row.

## 1. Sentry investigation (read-only, ~20 min). Do this before night 7.
1. Open Sentry Explore → Traces, filter `nightshift.night_id:5`, and sort `invoke_agent` by duration.
2. Look at the slowest item: 1,956s on the 1B fallback, while the per-model timeout was 240s then (`git show 71a62f6`). Read the child `chat` span durations.

Hypotheses (confirm in the trace; don't assert either):
- **(a) The abort does not close the Ollama request.** With `OLLAMA_NUM_PARALLEL=1`, the abandoned 4b generation blocks the 1b call.
- **(b) A timing gap** from laptop sleep or a stall.

If (a) holds:
- In `triageItem`, race `generate` against a timer that rejects at `timeoutMs`.
- Test: a fake `generate` that ignores the abort signal still falls through at about the timeout.
- This fix may go into night 7. It protects every remaining night.

If the night-5 traces are missing, tell the story from a later night or not at all. Never reconstruct a trace.

## 2. Mastra: per-item workflow (~3.25h, lands for night 8)
Temporal stays the durable night across items. Mastra runs the per-item triage workflow inside the existing `triageChunk` activity. `workflows.ts` never imports `@mastra/*`. `@mastra/temporal` was rejected as too invasive this close to the deadline.

**Files**
- New `packages/core/src/triage/tools.ts`, built with `createTool` from `@mastra/core/tools`:
  - `searchDuplicates`: wraps `findDuplicates` (Tiger hybrid search).
  - `itemFacts`: reads the stored row (diff stats, has_tests, ci_status, account age, prior merged). No network calls.
- New `packages/core/src/triage/workflow.ts`: a factory `makeTriageWorkflow(deps)` (db, generate, health, abort signal injected) that builds:
  - `createWorkflow({id:'triage-item'})`
  - `.parallel([createStep(searchDuplicates), createStep(itemFacts)])`
  - `.map(→ buildTriageInput)`
  - `.then(classifyStep)`
  - `.then(enforceRulesStep)` (parse, 40-line TRIVIAL cap, DUPLICATE citation, two-tells spam)
  - `.commit()`
- `agent.ts`: extract `generateWithFallback()`. `triageItem` becomes `generateWithFallback` plus parse, with unchanged behaviour.
- `batch.ts`: one workflow run per item. Keep per-item isolation and `ModelsUnavailableError` semantics.
- `index.ts`: exports.

**Steps**
1. **Spike (20 min):** does `createRun()` / `start()` work without a `Mastra` instance? If not, wrap it in `new Mastra({ workflows })` with no storage.
2. **Retries:** disable Mastra step retries. Temporal is the only retry authority.
3. **Outages:** `classifyStep` returns `{unavailable:true}` instead of throwing, and `batch.ts` rethrows a real `ModelsUnavailableError`.

**Tests**
- **Parity:** the user message rendered by the workflow path is byte-identical to the old path.
- **Rules step:** TRIVIAL_SAFE at 0.95 on +404/−10 comes out as NEEDS_HUMAN.
- **Outage:** all models down → throws and stores no row.

**Acceptance check:** `pnpm nightshift triage --repo AbdulWasih05/nightshift --limit 2` stores 2 rows, and the steps appear in logs or Sentry. The suite is green.

**If blocked for more than 45 min:** keep only the `createTool` tools, called directly with `execute` spans, and claim "agent + typed tools" (no workflow steps).

## 3. Sentry spans (~1.2h, with Mastra)
- `telemetry.ts`:
  - add `traceTool(name, fn)` (op `gen_ai.execute_tool`, `gen_ai.tool.name`; never send arguments or results)
  - add `traceRules(fn)` (`nightshift.override`: `trivial_cap | dup_uncited | spam_one_tell | none`)
  - set `error.type` on failed chat spans
  - add `gen_ai.tool.name`, `error.type` and `nightshift.override` to the allowlist
- **Cost:** Sentry has no price for gemma3:4b. Do not claim Sentry showed $0. The $ counterfactual is computed in the post.
- **Test:** the allowlist keeps the new keys and drops `gen_ai.tool.call.arguments` and `gen_ai.tool.call.result`.
- **After night 8:** screenshot one trace (parallel tool spans, chat with tokens, rules span with override), plus an Explore chart of p50/p95 `gen_ai.chat` duration by model.

## 4. TabPFN: "likely to stall" (~4h)
**Data gate: PASSED** (read-only query, 2026-10-24, session cji).

Eligible rows:
- `kind='pr'`
- non-bot author
- created at least 14 days before collection
- at least 30 days after the repo's first stored PR

| Repo | Eligible PRs | Merged ≤14d | Rate |
|---|---|---|---|
| mastra-ai/mastra | 475 | 283 | 0.596 |
| temporalio/temporal | 1,123 | 486 | 0.433 |
| timescale/timescaledb | 664 | 506 | 0.762 |
| **All** | **2,262** | **1,275** | **0.564** |

The latest-30% test slice has 679 rows: 428 merged, 251 stalled. Both classes are well above the 40-row gate.

Caveat to check and state in the post: the corpus is the backfill's sample, not every PR. Timescaledb reaches back to 2018 and is sparse, so the history is not uniform across repos. Report per-repo metrics, or restrict training to a common date window.

**Label:** `merged_at IS NOT NULL AND merged_at - created_at <= 14 days`.

**Features** (all known at triage time, all present on corpus and live rows):
- `repo`
- `author_is_bot`
- `is_member` (OWNER/MEMBER/COLLABORATOR)
- `author_prs_30d`, `author_merged_30d`, `author_closed_unmerged_30d` (window `[t−30d, t)`)
- `title_len`, `body_len`
- `body_refs_issue`
- `conventional_prefix`
- `docs_or_typo_title`
- `created_dow`, `created_hour_utc`

**Excluded as leakage:** labels, draft, comment counts, fine-grained author_association, diff stats.

**Split:** time-ordered 70/30, with a 14-day embargo before the test start.

**Baselines:**
- majority class
- the rule "`is_member` OR `author_merged_30d > 0`"
- optionally logistic regression

**Metrics:** accuracy, AUC, Brier score, and the flag's precision at p<0.25. Report them overall and for outside contributors only.

**Files**
- `db/migrations/008_merge_predictions.sql`:
  - a `pr_features(item_id)` view/function (one source of features for train and serve)
  - `predictor_runs`
  - `merge_predictions` (UNIQUE item_id, night_id)
- `sidecars/tabpfn/app.py` + `requirements.txt` (`tabpfn`, `fastapi`, `uvicorn`):
  - stateless
  - numeric features only
  - no DB credentials
  - `GET /health`, `POST /predict`
- `packages/core/src/tabpfn.ts`:
  - `loadFeatureRows`
  - `timeSplit`
  - `baselines`
  - `metrics`
  - `predictClient`
  - `ensureSidecar`
- CLI: `nightshift tabpfn eval` writes `docs/eval/tabpfn-YYYY-MM-DD.md` and a `predictor_runs` row; `nightshift tabpfn predict --night N`.
- `digest.ts`:
  - a "Likely to stall (P(merge in 14d) < 0.25)" section with one accuracy line citing the run id
  - nothing when there are no predictions
- Temporal:
  - a `predictMerge` activity between triage and digest, guarded with `patched('merge-odds-v1')`
  - non-fatal
- Leave `TriageInput.p_merge` null (feeding it to the model would be a prompt change).

**Setup notes**
- **Licence:** TabPFN asks for a licence login on first use (`TABPFN_TOKEN` when headless). Do it early.
- **Weights:** prefer `ModelVersion.V2` (Apache 2.0 plus attribution). The default newer weights are non-commercial.
- **CPU:** keep training to 1,000 rows or fewer for V2 (subsample the most recent rows).
- **Cloud fallback:** `tabpfn-client` sends numeric features to Prior Labs. Disclose it if used.

**Tests**
- **Leakage (DB):** a later merge contributes 0; PRs younger than 14 days are excluded.
- **Split:** time-ordered, with the embargo applied.
- **Digest:** no section without predictions; the accuracy line appears only with a `predictor_runs` row.

**If TabPFN does not beat the rule baseline:** say so, or enter with the outside-contributor slice only. Never drop the baseline or the held-out split.

**Cut order if it slips:**
1. the Temporal activity (run `tabpfn predict` by hand)
2. the outside-contributor slice

## 5. ElevenLabs: SKIP
Build it only if 1–4 are done by Sun 12:00 GST.

- Opt-in `nightshift speak`.
- Sends headline counts and own-repo titles only, never partner text.
- Disclose it in the README.

## Overall cut order
1. ElevenLabs
2. the TabPFN Temporal activity
3. the Mastra workflow (keep the tools)
4. the Sentry rules span

## Docs relied on
- https://mastra.ai/docs/workflows/overview
- https://mastra.ai/docs/agents/using-tools
- https://mastra.ai/reference/workflows/run-methods/start
- https://docs.sentry.io/platforms/javascript/guides/node/tracing/instrumentation/ai-agents-module/
- https://docs.sentry.io/platforms/javascript/guides/node/agent-tracing/manual-instrumentation.md
- https://github.com/PriorLabs/TabPFN
- https://github.com/PriorLabs/tabpfn-client
