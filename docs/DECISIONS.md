# Decisions

Dated log of every cut, failure, prompt change and reverted change.

## 2026-10-21

- **Name: Nightshift.** First choice in the brief, no "sloth". `.tech` deferred; see the late entry below.
- **Partner repos (read-only):** `mastra-ai/mastra`, `temporalio/temporal`, `timescale/timescaledb`. Traffic for 2026-10-14 to 2026-10-21 from the GitHub search API: mastra 798 PRs / 273 issues, temporal 97 / 6, timescaledb 50 / 10. `temporalio/samples-typescript` (3 / 0) and `timescale/pgai` (0 / 0) dropped: too quiet to measure anything.
- **Own repo (write mode):** `AbdulWasih05/nightshift`, the project repo itself. It is the only entry in the hard write allowlist (`packages/core/src/allowlist.ts`), a frozen source constant. Config cannot widen it, and a partner repo in write mode fails config load.
- **Two GitHub clients.** The collector's client rejects every non-GET request in an Octokit `before` hook. The write client is bound to one allowlisted repo and rejects mutations targeting any other owner/repo. This is the second fence behind the approval gate.
- **Per-repo cap 200 items/night, oldest-first.** When the cap is hit, the cursor stops at the last processed item, so the remainder is collected next run and nothing is skipped.
- **Local Postgres = `timescale/timescaledb-ha:pg17` in Docker** until the Tiger Cloud service URL is in `.env`. Same image Tiger Cloud runs, so pgvector/tsvector behave the same. Switching means changing only `DATABASE_URL`.
- **Model: `gemma3:4b`**, per the brief. `gemma4:e4b` is already on the laptop, but the stack is fixed; revisit only if 4B accuracy is poor after night 1, and log it here if so.
- **Docker Desktop/WSL wedged on the build laptop** (engine pipe missing, `wsl --shutdown` hung). The DB-backed collector run is blocked until Docker or the Tiger service is reachable. The GitHub half is verified separately with `scripts/dev/smoke-github.ts`: temporalio/temporal had 68 items updated in 24h (63 PRs), and diff stats, test detection, CI and prior-merged counts came back correct.
- **CLI exits explicitly**: the Octokit throttling plugin (Bottleneck) holds the event loop open, so a script never exits on its own. Found in the smoke test.
- **Commits:** feature branch only, at most 5 commits/day, so units are batched per commit rather than one commit each.

### Builder-review of unit 0+1 (2026-10-21, before first commit)
Fixed:
- **Blocker: the write allowlist could be bypassed** with a literal URL (`POST /repos/mastra-ai/mastra/...` while passing allowlisted owner/repo params) or a per-request `baseUrl`. The hook now checks the fully resolved URL against `https://api.github.com/repos/<own repo>/`. Regression tests cover the literal-URL, baseUrl and `/gists` cases.
- **Blocker: one bad item could block a repo every night.** A NUL byte or lone surrogate in a body broke the upsert, or a failing PR enrichment rejected the whole batch. Strings are now scrubbed before insert, enrichment and upsert errors are caught per item and stored in `collect_errors` (surfaced in the digest), and the run continues.
- **Offset pagination over a moving sort could skip items.** Replaced with keyset pagination on `since` (`packages/core/src/paginate.ts`). It dedupes by number, keeps the newer snapshot if an item is updated mid-scan, and steps by offset only when a whole page shares one timestamp. The cursor is now the max GitHub `updated_at` seen, not laptop time. Items whose stored `updated_at` is unchanged are skipped, so re-listed items cost nothing and do not count toward the cap.
- **"Prior merged" leaked the label into TabPFN.** It counted the PR's own merge and any later ones. Now per item: `merged:<created_at`. Account age is cached only on successful lookups.
- **The token is now required.** Rate-limit waits over 120s fail the request instead of sleeping for an hour; the Temporal retry handles it.
- `--max` and `--since` are validated. PR files are paginated up to 300 and check runs fully.

Not fixed, by choice:
- **CLI `collect` creates no `nights` row.** Manual collection is not a night. NIGHTS.md counts triage rows per night created by the workflow, so manual runs cannot inflate it.
- **`createWriteClient` does not check approvals.** The `post` command (unit 6) must refuse without an `approvals` row. That is its acceptance check, with a test.
- **Token scope is the server-side fence.** `.env.example` now asks for a fine-grained PAT limited to the own repo. Still to do: create that PAT before night 1 (Wasih).

### 2026-10-21, late
- **Fine-grained PAT:** it can only be scoped to the repo once the repo exists, so it gets created right after the repo is created (Oct 22). Until then, read-only collection uses the `gh` login token passed inline, never saved, through the read client that refuses non-GET requests. Night 1 must run on the scoped PAT.
- **.tech domain: deferred.** Waiting to see what last week's .tech category winner did, then choosing the approach (dashboard on `<name>.tech` vs dropping the category). Nothing in core depends on it.

## 2026-10-22

- **Workflow change: one feature branch per unit, PR, squash merge into `main`** (user's call). `main` is the default branch and the repo allows squash merges only. Each unit costs 2 contributions (PR + squash commit); the budget is 7/day.
- **All models go through Mastra's OpenAI-compatible config** (`{id, url, apiKey}`), so local Ollama and the Render-hosted fallback share one code path. `structuredOutput` uses `errorStrategy: 'fallback'` with a sentinel, and our own parser re-reads the raw text. The parser, not the model's JSON mode, is the source of truth.
- **Fallback semantics:** a model that *errors or times out* (240s) hands over to the next model. A model that *answers with garbage* does not: that is NEEDS_HUMAN with `parse_ok=false`, so the 1B model never silently overrides a 4B answer.
- **Post-parse rules enforced in code, not trusted to the prompt:** DUPLICATE must cite a number from the offered candidates; SPAM_OR_SLOP needs two evidence items; TRIVIAL_SAFE over 40 changed lines (non-bot) becomes NEEDS_HUMAN; drafts are trimmed to 80 words. Trigger for the trivial rule: in the pre-flight, v1 put temporal#11774 (+404/-10, a concurrency fix) in TRIVIAL_SAFE at 0.95. Prompt v1 itself is unchanged.
- **Speed:** gemma3:4b takes 48-61s per item on the build laptop. A ~250-item night is 3.5-4h, which fits 02:00-06:00. Offline re-evals are the expensive part; keep labelled sets focused.
- **Duplicate corpus:** the nightly collector only sees the last 24h, but duplicates are usually older. `nightshift backfill` stores 90 days of title/body/state (`corpus_only`, never triaged, cursor untouched). mastra backfill still to do.
- **Duplicate gate calibrated on real data** (temporal, 1,559 items): nearest-neighbour cosine is >= 0.80 for 89% of items, >= 0.90 for 31%, >= 0.93 for 19%. Related-but-distinct pairs sit at 0.87-0.89, and the duplicate request pair #12211/#11497 at 0.96. Gate: vector-only >= 0.92; both halves agree at >= 0.85 with >= 3 shared title terms; keyword-only >= 4 shared title terms.

### Builder-review of unit 2+3 (2026-10-22)
Fixed:
- **Blocker: timeouts never fell through to the next model.** Mastra 1.79 does not throw on abort; it resolves with `text: ''` and `finishReason: 'aborted'`. A hung 4b would have been logged as a parse failure on every item, at 240s each. `mastraGenerate` now throws `ModelTimeoutError`. The test mimics the real resolve-on-abort behaviour, not a rejection. A per-run circuit breaker skips a model after 3 consecutive failures.
- **Duplicate gate too loose on real data.** Candidates must now be the same kind, older than the item, not referenced by it ("Fixes #1"), and, for PRs, still open (a duplicate PR is competing work). Shared terms are counted over titles only, ignoring lexemes under 3 chars and hyphenated compounds. Keyword-only matches need >= 4 shared terms covering >= 60% of the shorter title: temporal#12622 vs #12137 shared only the common phrase "task queue user data", and gemma3:4b called it a DUPLICATE.
- **Demotions kept the model's draft.** A spam call overruled to NEEDS_HUMAN still carried "this looks like spam". Every demotion now clears `draft_reply` and caps confidence at 0.5; NEEDS_HUMAN never carries a draft.
- **TRIVIAL_SAFE now fails closed:** a PR of unknown size is not trivial, and only dependabot/renovate with a dependency-bump title are exempt from the 40-line cap.
- **Per-item isolation** in `triageBatch` (shared by CLI and workflow): duplicate-search failure means no candidates; a failed save is retried once, then recorded in `collect_errors` (stage `triage`) and the item stays pending. Embedding failure is non-fatal, and a failing batch is retried item by item.
- Keyword-only candidates send `similarity: null` instead of 0; confidence 1.5 is out of range, not 1.5%.
- The embedder unloads after each call (`keep_alive: 0`), so it does not take VRAM from gemma3:4b on the 4 GB GPU.

Not fixed, by choice:
- **SPAM_OR_SLOP "two tells" counts evidence items, not independent tells.** Revisit with night-1 data; there are no spam examples yet.
- **Bug found in the latency check: backfill hid items from the collector.** The collector skips items it already holds at the same `updated_at`, and backfilled corpus rows counted as already held. timescaledb collected 5 of 27 items updated in 26h; the other 22 would never have been triaged. Corpus-only rows now never count as unchanged. A DB test covers it, and a re-collect gives 27/27.

### Builder-review of unit 4+5+9: workflow, digest, Sentry (2026-10-22)
Fixed:
- **Blocker: items outside a night were never triaged.** A night only triaged what its own collect stamped: the 69 items collected by the CLI today, and anything left over by a partial night, were lost. New `claimBacklog` step after collect: claims every open, non-corpus item that has no triage row (current prompt) newer than its last collection.
- **Blocker: an Ollama outage was recorded as verdicts.** Every model failed fast, the item was saved as NEEDS_HUMAN with `model_path='none'`, the chunk "succeeded", and the night reported `ok`. Now `ModelsUnavailableError` stores nothing and fails the activity, so Temporal backs off (1 min doubling to 10 min, 10 attempts) and resumes at that item. The breaker half-opens after 5 minutes instead of staying open all night.
- **Stale attempts after laptop sleep.** collect, embed and triage now heartbeat and honour `cancellationSignal`; a cancelled collect can never write the cursor.
- **A night could end with no row, or stuck in `running`.** DB-only steps retry without an attempt limit for up to 3 hours. Everything after `startNight` is in try/finally, so the digest and `finishNight` always run. Found while testing this: the TS SDK rejects `maximumAttempts: 0`; omitting it means unlimited.
- **Repos are collected one at a time** (they share one GitHub search budget). PRs whose enrichment failed are retried next night instead of being stuck un-enriched.
- **Digest:** one file per night (`<date>-night<id>.md`). The file lists every item, every bucket included; only the terminal summary is shortened. The "est." line states its assumptions. The cost line counts hosted calls instead of always printing $0.00.
- **Sentry privacy is now an allowlist**, not a denylist: only named metadata attributes leave the laptop. Breadcrumbs are dropped, URL query strings are off (GitHub search URLs contain logins), and error events keep the exception type only. A unit test asserts that prompt, structured-output, URL-query and SQL attributes are removed.
- **Trigger** comes from Temporal's `TemporalScheduledById` search attribute, not a workflow-id prefix (the TS client's id is `<scheduleId>-workflow-<ts>`).
- **NIGHTS.md** separates scheduled nights from manual runs, and shows "first time" item counts so busy items re-triaged across nights are not double-counted.
- **night-stack.ps1:** probes 127.0.0.1, waits up to 60s for the port, and checks that the worker reached "polling" (with a 15s grace for the cmd→pnpm→tsx→node chain).

Not fixed, by choice:
- **No keep-awake in code**; it needs admin (`powercfg /requestsoverride`). The launcher prints the instruction. If the laptop sleeps past the schedule's 6h catch-up window, the night is skipped, and that will show as a missing night in NIGHTS.md.

### Incident: test night 3 ran uncapped (2026-10-22, ~10:37 IST)
- Intended: a manual night on mastra capped at 4 items (`--max 4`).
- What happened: `TaskStop` on the backgrounded `pnpm nightshift worker` killed the pnpm wrapper, not its node child. The old worker (code without `--max`) kept polling and picked up the workflow, queuing 200 items at ~100-160s each, which would have run into the 02:00 night.
- Action: terminated the workflow after 9 items, marked night 3 `failed` with this note in the DB, and killed both worker processes. The 191 untriaged items carry over through `claimBacklog`.
- Prevention: workers are started only through `scripts/night-stack.ps1`, which detects any running worker process chain.

### Run time is the user's choice (2026-10-22, Wasih's call)
- The digest is not tied to 02:00. `nightshift schedule --at 13:30 [--tz Asia/Dubai]` sets the daily time (saved to `nightshift.config.json`), `--cron` handles anything else, and `nightshift run` gives an immediate summary. `nightshift schedule --once-in N` fires the scheduled path once, N minutes from now, without changing the daily time; that is how night 1 is tested tonight.
- Default stays 02:00 in the machine's timezone (Asia/Kolkata on the build laptop).
- Sentry DSN set; the worker restarted between runs and logs `sentry: on`.

## 2026-10-22 late: compressed schedule, publish Saturday ~19:00 IST (Wasih's call)
- **Cut:** ElevenLabs, GitHub Action, Entire, Tinker fine-tune, changelog draft, .tech. None is core, and each costs hours we now spend on real nights and the write-up. The post mentions none of them as shipped.
- **Kept, time-boxed:** dashboard on Render + Auth0 (Token Vault 45 min, otherwise stubbed and logged). TabPFN ~2h, otherwise cut and logged.
- **Nights:** night 5 (scheduled one-off at 23:01 Thu) and night 6 (Fri). An optional Saturday afternoon run is listed as manual. The post reports exactly the nights in NIGHTS.md.
- **Reversed the same evening (Wasih):** nothing is cut. ElevenLabs, GitHub Action, Entire, Tinker (its Friday-night 250-label go/no-go rule from the brief still applies) and the changelog draft are back in scope, built after core. .tech stays deferred pending last week's winner. Render deploys from a "Deploy to Render" button (render.yaml blueprint) in the README.

## 2026-10-23

- **Laptop rebooted at 23:42 IST, ~40 min into night 5**, and nothing restarted: Docker, the Temporal dev server, the worker and Ollama were all down until 12:25 the next day. The 02:00 run was missed: its 6h catch-up window had passed by the time Temporal was back. Night 5 resumed from Temporal's SQLite state when the stack was restarted (9 → 12 items within minutes); no work was lost and nothing was triaged twice.
- **CPU budget on a 4-core laptop (Wasih's call):** the night must not take the whole machine.
  - Gemma runs from Modelfile copies of the same weights with `num_thread 3` (`nightshift-gemma3-4b`, `nightshift-gemma3-1b`; `TRIAGE_MODEL_TAG`). `model_path` still records `gemma3:4b`.
  - `OLLAMA_NUM_PARALLEL=1` and `OLLAMA_MAX_LOADED_MODELS=1`.
  - Postgres is capped at 1 CPU / 1 GB (`shared_buffers=128MB`).
  - Heavy builds and tests are kept away from night runs.
- **`.claude/` removed from the repo** (local Claude Code config, not project code) and gitignored.

### Builder-review of unit 6: review loop + approval gate (2026-10-23)
Fixed:
- **Blocker: posted text could differ from what the human read.** The digest shows 90 chars of a draft, `approve` saved the full DB text unseen, and a re-upsert could rewrite the draft after approval. Now `approve` prints the full draft and asks y/N (or takes `--hash` of the text shown); the approval records only text whose hash matches; `saveTriage` never rewrites a row that has an approval.
- **Blocker: the same reply could be posted twice** (concurrent posts, comment created then DB insert failed, Octokit retrying a 5xx POST). The `post` row is now claimed before the network call, under a unique index of one post per GitHub item (not per triage row, so a later night's draft for the same issue cannot post again). Writes go out with `retries: 0`; a failed call leaves the claim for a human to check on GitHub. Closed items are refused.
- **Labels are per (item, night)** (migration 007). A re-triaged item gets a fresh verdict, and re-labelling never rewrites an earlier night's score.
- **Eval:** live scores use only each night's own prompt; replay comparisons score base and candidate on the identical (item, night) pairs and fail if the counts differ; replays where no model answered are stored, not dropped; a parse-failure fallback never counts as correct (NIGHTS.md too).
- **claimBacklog** ignores offline replay rows. `review` re-prompts on a typo, requires an explicit bucket for parse failures, and lists what was skipped. `approve` on a read-only repo records the decision for the stats and says nothing will be posted.
- **Tiger Data (Tiger Cloud) is the shared database** for the laptop and the hosted dashboard: PostgreSQL 18.6, TimescaleDB 2.31, pgvector 0.8.7. All 7 migrations applied cleanly. Once the laptop also points at it, Docker is not needed during runs (it was ~1.4 GB of RAM on a 16 GB laptop, mostly the WSL VM).
- **TLS to Tiger is pinned, not disabled.** Tiger presents a chain rooted in Timescale's own CA (`CN=ca.timescale.com`, valid to 2027-10-20, SHA-256 06:5A:75…:64:57), which Node rejects as "self-signed certificate in certificate chain". `certs/tiger-ca.pem` (public) is pinned in `pgConfig` with `rejectUnauthorized: true`; `DATABASE_SSL_CA` overrides it.
- **`pnpm night`** = start whatever is not running (Docker/Postgres, Ollama, Temporal, worker) + a scheduled run 2 minutes later. Runs happen when the laptop is on: no logon task, no sleep-setting changes (Wasih's call). If the laptop sleeps, a run pauses and resumes on wake.
- **Ollama went down mid-night 5** (likely its auto-updater; it reported 0.40.9 available). The outage path worked as designed: no rows were stored and Temporal backed off until Ollama returned. The triage retry limit (10 attempts, about 1h) is too short for a long outage; it becomes "retry up to 6h" after night 5 finishes (changing workflow options mid-run is not safe).
- **Night 5 ended `partial`: 19 of 299 items triaged. My fault.** Items ran at 54-133s on gemma3:4b until I rebuilt the dashboard twice (Next.js builds) during the night, on a laptop with ~3 GB free. Gemma was starved, both models hit the 240s per-call timeout, and the last item took 1,956s on the 1B fallback. The triage activity used up its 10 attempts and the night closed. Changes: (1) no builds or test suites while a night runs, now a rule; (2) per-model timeout 240s → 480s (slow is not failed); (3) the triage activity retries without an attempt cap for up to 10h (`scheduleToCloseTimeout`), backing off to every 10 min. The 280 untriaged items carry over through `claimBacklog`.
- **Moved to Tiger Data.** `pg_dump --data-only` from the local container into Tiger (3m42s); every table's row count matches (5,413 items and embeddings, 46 triage rows, 5 nights). Hybrid duplicate search returns the same result on Tiger. `DATABASE_URL` → Tiger; `LOCAL_DATABASE_URL`/`TEST_DATABASE_URL` → local Docker, used only by tests (which refuse a non-local URL). The launcher skips Docker when the database is remote.
- **Nothing heavy idles (Wasih's call).** Each run starts Ollama itself (`ensureModels`) and, after `finishNight`, unloads the models and stops Ollama (`releaseModels`; `NIGHTSHIFT_STOP_OLLAMA_AFTER_RUN=0` keeps it). Docker is not started at all with the Tiger database. `pnpm stack:down` stops everything (dashboard, worker, Temporal, Ollama, Docker Desktop) and refuses while a night is running.
- **Dashboard UI:** an engineering case-study document. `/` is the public case study (aggregate numbers only, live from Tiger); `/review` is the maintainer's triage report. Literata for reading, Inter for the interface, JetBrains Mono for code. Scroll-tracking pinned contents with a progress rail. Cards show GitHub facts (diff, files, tests, CI, author history) apart from the model's reasoning, and a rule override is shown as its own callout.

## 2026-10-24

- **First judge review** (`docs/reviews/review-2026-10-24-0058.md`). It found a near-identical entry, Hammock (overnight GitHub issue triage on local Gemma, Temporal, Mastra, Auth0), published Oct 23. Its evidence is fixtures only (8 issues, 8 dup pairs). Response: out-evidence, don't out-feature. The post becomes a field report from real nights on the partner repos, with the honest misses and a per-prompt-version accuracy curve.
- **README privacy claim corrected.** "Contributor data stays on your machine" was false once items moved to Tiger Cloud (2026-10-23). It now reads: inference is local, items live in a Postgres you control, and Sentry gets allowlisted metadata only.
- **Category rule (Wasih's call):** if our use of a partner is vague, cut it; if it can be made genuinely load-bearing and the category has few entries, build it properly. A project can win only one category, and decorative entries cost credibility.
  - **Cut: Tinker.** It needs a fine-tune at least 5 points better on a held-out set, and we don't have enough labels for one.
  - **Cut: Entire.** Decorative here, and Wasih already won it in the Weekend round.
  - **Cut: Copilot.** Decorative; the GitHub Action is not our headless mode.
  - **Being planned, not yet decided:** Mastra (tools / workflow steps), TabPFN (stall/merge prediction from stored history with held-out accuracy), Sentry (one debugging story found through a trace), ElevenLabs (opt-in spoken digest). Each one is kept or cut against the rule above, with the reason logged here.
- **Maintainer UX scope, in order:** (1) one-tap bucket correction on dashboard cards, written to `labels_human`, which is also the labelling workflow; (2) next-step verb + evidence chips instead of model prose; (3) a "your 15 minutes" time-budget view; (4) editable repo policy, where each save is an immutable prompt version scored with `nightshift eval --replay` before adoption; (5) a code-level prompt-injection guard, which has to sit outside the prompt once the prompt is user-editable.
- **Night numbering:** night 6 was the end-to-end test on the own repo (3 items; one approved reply posted through Token Vault, issue #5). Tonight's full run is night 7.
- **TabPFN built (unit 8): "likely to stall" from stored repo history.**
  - Training data is only PRs opened ≥30 days into each repo's collection window. The backfill took items *updated* in the last 90 days, so PRs opened earlier are survivors: 50-60% still open, ~0% merged in 14 days. Mastra is excluded (21 days of history).
  - Result, predictor run 1: 63.1% vs the rule's 61.8%. The paired bootstrap interval crosses zero, so we do **not** claim it beats the rule. As the digest's stall flag: 73% precision vs a 45% base rate.
  - The prediction feeds the digest only, never the triage model (`p_merge` stays null), so it cannot disturb the prompt eval.
  - The sidecar runs locally, gets numbers only, is pinned to `tabpfn==2.2.1` (v2 weights, Apache 2.0 with attribution) and is stopped after each run.
  - Not done: a Temporal activity. `nightshift tabpfn predict --night N` is run by hand after a night (plan cut-order item 2).
  - Whether to enter the TabPFN category with a tie on accuracy and a useful flag is Wasih's call.
