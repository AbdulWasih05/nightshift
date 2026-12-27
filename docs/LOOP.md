# Build loop log

One entry per unit: plan before, reflect after. The post's "How I Built It" is written from this file.

## 2026-10-21 · unit 0+1: scaffold, schema, collector

**Plan**
- Acceptance: `pnpm nightshift collect` stores items for the own repo and `temporalio/temporal`, and `SELECT kind, count(*) FROM items GROUP BY repo, kind` matches the GitHub UI's "updated in last 24h" count. `pnpm test` green, including allowlist enforcement.
- Could go wrong: GitHub search API (30 req/min) throttles the per-author merged-PR lookup on mastra (~150 items/day); Docker Desktop on Windows slow to start; Tiger Cloud signup takes longer than planned.
- Cut if it does: author_prior_merged becomes null for uncached authors (TabPFN tolerates missing values); run Postgres locally in the timescaledb-ha image (same image Tiger Cloud runs) until the Tiger service is up.

**Verify** (22:55 GST, after Docker restart)
- `pnpm nightshift collect --repo temporalio/temporal`: 66 items (62 PRs, 4 issues) in 155s, 0 rows in `collect_errors`. All 62 PRs have diff stats; 26 have failing CI. The 2 PRs with null author facts are `claude[bot]` and `temporal-cicd[bot]` (by design).
- Immediate second run: 1 item in 4.9s. Unchanged items are skipped, so the cursor does not re-collect.
- Own repo: 404, as expected. It is created after midnight.

**Reflect**
- Slower than planned: Docker Desktop/WSL wedged and never came up, which cost about an hour before a manual WSL restart fixed it. The GitHub half was verified separately with a smoke script on temporalio/temporal and timescale/timescaledb.
- Next unit: write the pure core (pagination, scrubbing, mapping) as functions with fakes first. The reviewer's three blockers were all in I/O glue that the first tests never touched.
- For the post: "The first review found a way past my own write allowlist: GitHub's client checked the owner/repo parameters, not the URL actually sent. The guard now checks the resolved URL, and the bypass is a regression test." 

## 2026-10-22 · unit 2+3: triage agent + hybrid duplicate search

**Plan**
- Acceptance: `pnpm nightshift triage --repo temporalio/temporal --limit 5` stores 5 triage rows with a parsed bucket, model path, tokens and latency. `pnpm nightshift dups` returns a real duplicate pair. Tests: contract parser + NEEDS_HUMAN fallback, fallback chain, seeded duplicate pair (keyword-only and vector-only catches).
- Could go wrong: Mastra structured output not working with Ollama's OpenAI endpoint; gemma3:4b too slow on this laptop; vector similarities too uniform to separate duplicates.
- Cut if it does: call Ollama directly from a Mastra tool; cap mastra at 100 items/night; keyword-only duplicates.

**Verify**
- Mastra 1.79 + Ollama `/v1` + structuredOutput work. Cold start 93s, warm 14.5s on a tiny prompt.
- Real items: 48-61s each, ~1,100 tokens in / ~130 out, 5/5 parsed. GPU is an MX130 (4 GB) with 61% offload.
- Backfill of 90 days for temporal + timescaledb: 2,409 corpus items, 2,476 embedded, 11m22s.
- 62 tests green, including 4 against a real throwaway Postgres.
- After review fixes: 70 tests. A 5-item re-run with candidates: 2 oversized "trivial" calls demoted, 1 draft dropped from NEEDS_HUMAN, 1 false DUPLICATE (temporal#12622, keyword-only on a common phrase), which led to the coverage gate. Latency 57-164s per item, worse than the morning's 48-61s.

**Reflect**
- Slower than planned: duplicate-gate calibration. The 0.80 cosine gate would have offered a "duplicate" for 89% of temporal items, because same-repo text is all alike. Measured the nearest-neighbour distribution before choosing 0.92.
- Next unit: measure the real data distribution before picking any threshold.
- For the post: "gemma3:4b called a 414-line concurrency fix TRIVIAL_SAFE at 0.95 confidence. The fix isn't a better prompt; the parser enforces the rules a 4B model can't be trusted with: duplicates must cite a candidate, spam needs two tells, and 'trivial' means under 40 lines."

## 2026-10-22 · unit 4+5+9: Temporal workflow, digest, Sentry

**Plan**
- Acceptance: `nightshift run` executes collect, embed, triage and digest through Temporal and writes `docs/digests/*.md`. The 02:00 schedule exists. `nightshift preflight` is all green except the Sentry DSN (pending from Wasih). The workflow test survives a failing activity and replays deterministically.
- Could go wrong: Temporal's webpack bundling of TS workflows under ESM/tsx on Windows; laptop sleep; Sentry leaking contributor text.
- Cut if it does: run the workflow from a prebuilt JS bundle; cut Sentry to manual spans only.

**Verify**
- Smoke nights 1-2 ran end to end (0 items). Temporal tests: 3 (retry + dead repo + replay; config rejection; crash still writes the digest and fails the night). 83 tests total.
- Preflight: DB, allowlist, prompt, fine-grained token, Ollama models, schedule (next: Fri 02:00 IST) and worker all ok; Sentry DSN missing.

**Reflect**
- Slower than planned: an orphaned worker process silently ran old code and turned a 4-item test into a 200-item night. Process supervision on Windows needs its own script, not a backgrounded shell.
- Next unit: run real data through the exact production path (scheduled worker, launcher script) before trusting a test.
- For the post: "The worst bug of the day was in the scheduler, not the model. If Ollama was down, every item came back 'no model answered' and was filed as NEEDS_HUMAN, and the night reported success. Now an outage fails the activity and Temporal waits for Ollama to come back."

## 2026-10-24 · unit 8: TabPFN "likely to stall" (session cji)

**Plan**
- Acceptance: `pnpm nightshift tabpfn eval` prints a held-out table (TabPFN vs majority and a one-rule baseline, n_train/n_test, test date range) and writes `docs/eval/tabpfn-YYYY-MM-DD.md` plus a `predictor_runs` row; `nightshift tabpfn predict --night N` stores `merge_predictions`, and `nightshift digest --night N` shows a "Likely to stall" section citing the run id.
- Data: only PRs created ≥30 days into each repo's collection window (the backfill took items *updated* in the window, so older PRs are survivor-biased: 50-60% still open, ~0% merged in 14 days) and ≥14 days before collection. 775 PRs: temporal 543, timescaledb 232. Mastra has 21 days of history and is excluded.
- Could go wrong: TabPFN licence/weights download blocks on first use; TabPFN does not beat the rule baseline; CPU time.
- Cut if it does: the Temporal activity first (predict by hand after a night), then the outside-contributor slice. Never the baseline or the held-out split; without them the category is not entered.

**Verify**
- Real run, predictor run 1 (`docs/eval/tabpfn-2026-10-24-run1.md`): train 352, test 233 (temporal + timescaledb, opened 2026-09-28 to 10-07). TabPFN 63.1% vs majority 55.4% and rule 61.8%. Paired bootstrap vs the rule: +1.3 points, 95% interval −3.0 to +5.6, so the report says it does not clearly beat the rule. As a stall flag it is useful: 24 of 33 flagged PRs did not merge within 14 days (72.7%) against a 44.6% base rate; outside contributors 24/32 (75.0%) vs 53.6%. AUC 0.624. Without the snapshot text features: 59.7%, AUC 0.628.
- `tabpfn predict --night 5`: 11 open PRs scored, 3 flagged; the digest line cites run 1 and its report file.
- Migration 008 applied to Tiger. 113 tests green, with local Postgres actually up (a new guard test fails if TEST_DATABASE_URL is set but Postgres is down; until then the DB suites passed vacuously when Docker was off).
- Builder-review: 11 items, all fixed except the code-level record of each backfill window (`ws` is stored per run in `predictor_runs.details` instead; no gap found by a per-week count, and neither backfill hit its cap).

**Reflect**
- Slower than planned: the data, not the model. The backfill took items by *update* date, so older PRs in the corpus were survivors (50-60% still open). Found by plotting merge rate by month before training.
- Next unit: check how a table was collected before trusting any rate computed from it.
- For the post: "TabPFN ties a one-line rule on accuracy (63% vs 62%, the interval crosses zero), so I don't claim it beats it. What it is good at is the one thing the digest asks of it: of the PRs it calls likely to stall, 73% really do, against a 45% base rate."

## 2026-12-26 · sentry-v2, units 1 and 2: ground truth, one-item trace

**Plan**
- Acceptance: `npx tsx scripts/outcomes-13.ts` writes `docs/eval/outcomes-13.json` from the GitHub API; `npx tsx scripts/dev/trace-one.ts` prints every span the SDK sends for one model call, with its origin.
- Could go wrong: the October database, tokens and Sentry project are gone.
- Cut if it does: trace a fixture input instead of a database item.

**Verify**
- Outcomes: 7 merged, 4 completed, 1 not planned, 1 closed unmerged; 0 of 13 have a `marked_as_duplicate` event. #28015 was merged 93 minutes before night 7 started.
- Trace of mastra#27904 (fixture input, not an eval result): 1 HTTP request to Ollama, 1 `gen_ai.chat` span, 1 set of tokens (1192 in, 177 out). No double counting. Checked in the SDK's outgoing envelopes and in Sentry (new project `nightshift`, trace `116f36b8c48a4dc89e8e3a2759e16e5b`).

**Reflect**
- Slower than planned: two months of drift. The GitHub token had expired and Ollama needed `OLLAMA_MODELS` set to find its models.
- Next unit: check every credential and service before writing code that needs them.
- For the post: "One of the 13 'duplicates' had already been merged an hour and a half before my agent looked at it."

## 2026-12-26 · sentry-v2, unit 3: v2 flow, gate, tool spans

**Plan**
- Acceptance: `npx tsx scripts/dev/trace-one.ts v2` shows search, first chat, read_candidate and second chat inside one invoke_agent span; tests prove the gate rejects unread, invented and short quotes.
- Could go wrong: the second call overflows the 4096-token context; contributor text reaches Sentry; a slow v2 item trips the nightly heartbeat.
- Cut if it does: smaller body limit; content mode; keep nights on v1.

**Verify**
- 136 tests pass. Independent review: 1 blocker and 4 likely-to-bite, all fixed except shared-quote rejection (see DECISIONS).
- mastra#27904 through v2 (one fixture candidate, #24915; not an eval result): the model read #24915, quoted it correctly, described the difference itself, and still answered `same_problem: true`. The gate passed it, so the final verdict is a false DUPLICATE. 344 s (138 s first call, 205 s comparison) and 3667/270 tokens. The test suite was running at the same time, so the latency is not clean.

**Reflect**
- Slower than planned: the comparison costs more than the first call, because it reads two bodies.
- Next unit: score the comparison on all 13 before touching the prompt; one item is an anecdote.
- For the post: "It read the other PR, quoted it word for word, wrote down exactly how the two differ, and then said they were the same."

## 2026-12-26 · sentry-v2, units 4 to 6: replay, tuning, Set B

**Verify**
- Set A 11 -> 7 -> 0 -> 4 of 13 false claims (v1, original prompt, revision 1, revision 2). Dev 5 -> 3 -> 0 -> 3 of 5 real duplicates kept. Set B: false claims 6 -> 0 of 11, real duplicates 10 -> 5 of 11.

**Reflect**
- Slower than planned: the machine, not the model. Ollama's prompt cache grew to 9 GB and stopped the run four times before its own log explained why.
- Next unit: look at the biggest process before blaming the other apps.
- For the post: "I gave it two issues with identical text. It wrote that the difference was 'none', then said they were different problems."
