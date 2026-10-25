---
title: "My local AI called a 6,246-line PR 'trivial and safe'. That's why it never acts alone."
published: false
tags: devchallenge, hf26challenge, opensource, ai
---

<!--
EDITING RULES (two Claude sessions + Wasih edit this file):
- Use Edit only, never Write/overwrite. Each session touches only its own sections (owner in the HTML comment).
- Every number must trace to a repo file (docs/NIGHTS.md, docs/eval/*, docs/digests/*, docs/DECISIONS.md) or a DB export.
  Anything not yet traceable stays a TODO tag. No TODO may survive to publishing.
- Hammock is never named. The comparison is with GitHub Agentic Workflows and rule bots.
- Repo links use /blob/feat/dashboard/ (PR #4 merges after midnight IST, after publishing; keep the branch after the squash merge so these links keep working).
-->

*This is a submission for the [Hacktoberfest Open-Source AI Challenge Week 3: Slow and Steady](https://dev.to/challenges/hacktoberfest-week3-2026-10-19).*

## What I Built
<!-- owner: cji -->

> "As the ecosystem grew, maintainers started to face a massive flood of activity and burnout from the rise of low-effort PRs."
> ([hacktoberfest.com](https://hacktoberfest.com/llms-full.txt), on why pull requests no longer count toward rewards this year)

**Nightshift** is the maintainer's night shift. While you sleep, a local Gemma model reads every new PR and issue in your repos and puts each one in one of six buckets:

- duplicate
- spam or slop
- out of scope
- needs tests or info
- trivial and safe
- needs a human

It drafts a reply where one is needed and leaves you one digest for the morning.

**It never acts alone.** It does not post, label, close or merge anything by itself:
- **Partner repos are read-only in code.** The collector's GitHub client rejects every non-GET request.
- **Only one repo can ever be written to:** my own. The write allowlist is a frozen source constant with that single entry.
- **A reply reaches GitHub only after a human approves the exact text shown,** and at most once per item. The database enforces that.

<!-- IMAGE (upload to DEV, then replace this comment with the image link):
     docs/post-images/review-night7-header.jpg (the night 7 report: "Nothing was posted, labelled or closed without you", 40 / 25 / 6 / 71)
     docs/post-images/review-night7-labelling.jpg (one-tap Right/Wrong with evidence chips; 71/71 labelled)
     Alt text: "Nightshift's morning report for night 7: 40 items need you, 25 drafted replies wait for one click, 6 are trivial and safe." -->
![Nightshift's morning report for night 7: 40 items need you, 25 drafted replies wait for one click, 6 are trivial and safe](https://raw.githubusercontent.com/AbdulWasih05/nightshift/feat/dashboard/docs/post-images/review-night7-header.jpg)

I didn't test it on fixtures. I pointed it, read-only, at the repos of three of this challenge's partners: `temporalio/temporal`, `timescale/timescaledb` and `mastra-ai/mastra`. It ran for two scheduled nights (both cut short: once when the models kept timing out because I was building on the same laptop, once by me stopping it) and three manual runs. That came to 112 triage decisions on 111 real items: mastra 60, temporal 37, timescaledb 12, and 3 on my own repo ([STATS.md](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/docs/STATS.md), generated from the database). It's a small sample, and I say so. This post is the field report: what it caught, what it got wrong, and what I changed because of it.

**The honest headline.** I labelled night 7's 71 items by hand, and the 4B model, even behind my rules, was not good enough to trust:
- With the rules applied, it was right on **46 of 71 (65%)**. Filing *everything* under "needs a human" would have been right on **65 of 71 (91.5%)** ([eval report](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/docs/eval/2026-10-25-live-nights7.md), [STATS.md](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/docs/STATS.md)).
- **All 13 of its "duplicate" calls were wrong, and every one was related but not the same:** a sibling PR in a series, or a different bug in the same corner of the code. The search found the right neighbourhood every time. The model couldn't tell a neighbour from a duplicate.
- It called a 6,246-line refactor "trivial and safe".

None of that reached GitHub, because nothing does without a human. That is the design, and night 7 is the argument for it. The rest of this post is how it's built, where the rules already catch the model, and what I'm changing next.

The person who gets lazier is the maintainer at 7am. Instead of forty notification tabs, they get one page:
- what needs them
- which replies are already drafted and wait for one click
- what is safe to ignore

### What a maintainer already has

The strongest alternative is **[GitHub Agentic Workflows](https://github.github.com/gh-aw/blog/2026-01-13-meet-the-workflows/)**. A Markdown workflow runs an AI engine in Actions on every new issue. The agent itself gets no write permission, and separate [*safe-outputs*](https://github.github.com/gh-aw/reference/safe-outputs/) jobs apply the labels and comments it asked for. That is the same idea as Nightshift's two GitHub clients: the part that thinks cannot write.

**Where gh-aw wins:**
- There is nothing to install if you already live in Actions.
- It acts inside the repo.
- GitHub maintains it.

**Where Nightshift is different:**
- **One private digest a day** instead of a bot comment on every issue, in public, in real time.
- **An open model on your own machine.** There is no vendor model token, no prompt or diff goes to a model vendor, and the model calls cost $0.00 per night.
- **Duplicate memory:** hybrid search (pgvector plus full-text) over up to 90 days of each repo's history. A duplicate must cite a real earlier item, or it isn't called a duplicate.
- **PRs are judged on facts**, such as diff size and CI, and rules overrule the model where rules are better.
- **Accuracy is measured** against my own labels. v1 is the only prompt version so far, and each new version is scored on the same labelled items before it ships. A confidence threshold would not have saved night 7: the wrong duplicate calls came in at up to 0.98 confidence. Here a human reads every draft.

Rule bots like `actions/stale` and `actions/labeler` are the other baseline. Anything a rule does better stays a rule here too. The model only handles what rules can't: slop, near-duplicates, missing information.


## Demo
<!-- owner: Wasih + cjp -->

**Live dashboard: RENDER_URL** (on Render's free tier, so the first load after it has been idle can take about a minute). The public page shows the real aggregate numbers from the database. The review page sits behind Auth0 and is limited to me, because it can post. <!-- TODO(cji): replace RENDER_URL once the deploy loads with real data -->
The morning page, `/review`, is behind maintainer login. Each card leads with one next step (Review, Ask for info, Close as duplicate of #N, Quick merge check). Below that come chips built only from GitHub facts: diff size, tests, CI, first-time contributor, the duplicate it cites with its score, and age. The model's prose is folded away under "Model's reasoning". Under every card are two buttons, **Right** and **Wrong →**. That's how I labelled night 7's 71 items.

![The review page for night 7: each card leads with a next step and evidence chips, with one-tap Right / Wrong labelling; 71 of 71 labelled](https://raw.githubusercontent.com/AbdulWasih05/nightshift/feat/dashboard/docs/post-images/review-night7-labelling.jpg)

A draft only gets a Post button once it's approved. The first time you press it, GitHub is connected through Auth0, and you land back on the same card. These are the two replies that went out that way, on my own repo:
- [#5](https://github.com/AbdulWasih05/nightshift/issues/5#issuecomment-6373303034): "needs info", approved as drafted.
- [#6](https://github.com/AbdulWasih05/nightshift/issues/6#issuecomment-6373389268): a duplicate of #5. I edited it before approving, because the model claimed #5 was already fixed.

Both comments show "via nightshiftdemo", the GitHub App behind Token Vault. No token was stored in the app.

## Code
<!-- owner: cjp -->

{% github AbdulWasih05/nightshift %}

It's a pnpm monorepo in TypeScript:
- `packages/core`: collector, triage agent, duplicate search, digest, eval and the approval gate
- `packages/workflows`: the Temporal workflow, its activities and the schedule
- `apps/cli`: run, digest, review, approve, post
- `apps/dashboard`: Next.js
- `sidecars/tabpfn`: a small Python service

Every number in this post comes from a generated file: [STATS.md](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/docs/STATS.md), [NIGHTS.md](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/docs/NIGHTS.md), the [nightly digests](https://github.com/AbdulWasih05/nightshift/tree/feat/dashboard/docs/digests) and [docs/eval](https://github.com/AbdulWasih05/nightshift/tree/feat/dashboard/docs/eval). Each one is written by a script from the database, never by hand. Every cut, failure and reversal is dated in [DECISIONS.md](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/docs/DECISIONS.md).

## How I Built It
<!-- owner: cjp. From docs/LOOP.md and docs/DECISIONS.md. -->

### One night, end to end

```
02:00  Temporal schedule fires nightlyTriage
 ├─ collect       read-only GitHub client, per repo, keyset pagination, 200 items/repo cap
 ├─ claimBacklog  anything an earlier night didn't finish
 ├─ embed         nomic-embed-text → pgvector (Tiger Data)
 ├─ triageChunk×N 10 items per activity, heartbeats, resumes mid-chunk
 │                Gemma 3 4B → 1B fallback → strict parser + rules
 └─ finally       digest → finishNight → unload models, stop Ollama
morning  /review: read, label Right/Wrong, approve, Post (Auth0 Token Vault)
```

I built it in units. Each one followed the same loop: plan, build, verify, review, reflect.
- **Plan:** write down an acceptance check before starting.
- **Verify:** run that check against the real repos, not fixtures.
- **Review:** a skeptical reviewer agent that had never seen the code read the diff.
- **Reflect:** write down one line for this post.

The reviewer found a blocker in most units, and most of the stories below started there ([LOOP.md](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/docs/LOOP.md)).

### Gemma: a 4B model behind a strict contract

Gemma 3 4B returns one JSON object per item: a bucket, a confidence, a reason, evidence, and an optional draft reply. **My parser, not the model's JSON mode, is the source of truth.**
- Anything unparseable becomes "needs a human" and is never dropped. Across 112 decisions there were 0 parse failures.
- The 1B model takes over only when 4B *errors or times out*. If 4B answers with garbage, that stays a failure, so the smaller model never silently overrides the bigger one. 4B answered 109 items and 1B answered 3.

Then the 4B model taught me what it can't be trusted with. In pre-flight it called a 414-line concurrency fix "trivial and safe" at 0.95 confidence. A better prompt wasn't the fix. The parser now enforces the rules a 4B model gets wrong:
- "trivial" means under 40 changed lines, and a PR of unknown size is never trivial;
- a duplicate must cite one of the candidates it was actually shown;
- spam needs two tells.

Those rules changed the model's answer on **38 of 112 decisions (33.9%)**, and 37 of those were "trivial" calls on PRs over 40 lines or of unknown size. The largest was mastra#28051 at 6,246 lines ([STATS.md](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/docs/STATS.md)). A demoted item loses its draft, so an overruled spam call can't still say "this looks like spam".

**Why 4B and not something bigger:** the laptop's GPU is a 4 GB MX130. Even the 4B model only fits 61% of its layers on it, and the rest runs on the CPU. The 1B fallback answered just 3 items, at a 308-second median. That figure includes the 4B attempt it replaced.

To keep the laptop usable, both models run from Modelfile copies capped at 3 threads, with one request at a time. That costs speed: the median is 92 seconds per item.

### Temporal: the night has to survive the laptop

This runs on a 4-core laptop that reboots, sleeps and gets borrowed for other work, not on a server. Nobody staged the two failures below; they happened during real nights.

**The laptop rebooted 40 minutes into night 5.** Docker, Temporal, the worker and Ollama were all down until the next day. When I brought the stack back, the night resumed from Temporal's saved state on disk: 9 items became 12 within minutes. Nothing was lost and nothing was triaged twice, because each triage chunk is an activity that heartbeats its progress and resumes from it.

**One item took 1,956 seconds.** I blamed my own dashboard builds for starving the model, and wrote that down. The Windows event log disagreed:

| IST, Oct 23 | Event |
|---|---|
| 13:05:26 | mastra#26860 starts |
| 13:06:05 | Kernel-Power 42: the system enters sleep |
| 13:37:17 | Kernel-General 1: clock corrected on resume (S3 resume logged) |
| 13:38:01 | the item's row is saved |

That's 31 minutes of sleep and about 2 minutes of work. The workflow simply carried on after the wake. I corrected the log with a new entry rather than rewriting the old one. It also changed how I read speed. The per-item medians in this post are each item's own triage time, start to save. That includes any fallback timeout, and any sleep during the item, but not the idle gaps between items. Night 7 slept the same way, from 02:30 to 10:01, and picked up where it stopped.

The bug I'm least proud of was in the scheduler, not the model. When Ollama went down mid-night, my first version filed every item as "needs a human" and reported the night `ok`. Now an outage stores nothing and fails the activity, and Temporal backs off until Ollama is back.

Both scheduled nights ended "partial", and that's the honest state of a laptop agent:
- **Night 5:** a reboot, an Ollama outage, and my own builds during the run (a rule now).
- **Night 7:** the laptop slept from 02:30 to 10:01, then I stopped it at midday because I needed the machine.

In both cases the untriaged items carry over to the next night through `claimBacklog`. I don't keep the laptop awake: that was a deliberate choice, and nights pause while it sleeps.

### Tiger Data: duplicate memory

The nightly collector only sees the last 24 hours, but duplicates are usually older. So a backfill stores up to 90 days of each repo, about 5,500 items, in Tiger Cloud. That's Postgres 18 with pgvector and full-text search, and the laptop and the dashboard share it.

Duplicate search fuses vector similarity and title keywords. I measured before picking any threshold:
- **Vector similarity alone can't separate duplicates.** In one repo, 89% of items have a nearest neighbour at cosine ≥ 0.80, because same-repo text is all alike.
- **The gate:** vector-only at ≥ 0.92, both signals together at ≥ 0.85 with 3 shared title terms, or keyword-only with 4 terms covering 60% of the shorter title.

The 0.92 line came from a real pair. A genuine duplicate request, temporal#12211 and #11497, sits at cosine 0.96, while related-but-distinct pairs sit at 0.87-0.89.

The keyword rule came from a real miss. The model called temporal#12622 a duplicate of #12137 because both titles contained "task queue user data". They weren't duplicates.

### Auth0 for AI Agents: the token exists only at the moment of posting

**Reading and writing use two different GitHub clients.**
- The collector's client rejects every non-GET request.
- The write client is bound to the single repo in a frozen allowlist.
- The first review found a way past my own allowlist: the check read the owner/repo parameters, not the URL actually sent. It now checks the resolved URL, and the bypass is a regression test.

**A reply goes out only after three conditions hold:**
1. A human approves it. The approval is bound to a hash of the exact text shown, so an edited draft needs a fresh approval.
2. A unique index allows only one post per GitHub item. The post is claimed before the network call, so a retry can't double-post.
3. At that moment, Auth0 Token Vault hands the dashboard a short-lived GitHub token. No GitHub token is stored in the app.

In the end-to-end test on my own repo:
- I approved the reply on #5 as drafted ([the posted comment](https://github.com/AbdulWasih05/nightshift/issues/5#issuecomment-6373303034)).
- I edited the reply on #6 before approving it ([the posted comment](https://github.com/AbdulWasih05/nightshift/issues/6#issuecomment-6373389268)). The model had written that #5 was "already addressed", which wasn't true.

Both went out through the GitHub App. Sign-in skips Auth0's chooser and goes straight to the provider, and GitHub is connected the first time you press Post, not before.

### Sentry: metadata only

Each item is an `invoke_agent` span, and each model attempt inside it is a `gen_ai.chat` span. Spans carry tokens, latency, model and bucket. **The privacy rule is an allowlist:** only named metadata attributes leave the laptop, and breadcrumbs, URL queries and prompt text are dropped. A test asserts it.

That 1,956-second item is where the trace earned its keep:

![Sentry trace of night 5's slowest item: invoke_agent 32.60 min, chat gemma3:4b 31.87 min, chat gemma3:1b 43.21 s](https://raw.githubusercontent.com/AbdulWasih05/nightshift/feat/dashboard/docs/post-images/sentry-night5-trace-waterfall.jpg)

- **The item's `invoke_agent` span: 32.6 minutes.**
- **The 4B `chat` span inside it: 31.9 minutes,** with its HTTP call to Ollama held open the whole time.
- **Then a 1B `chat` span: 43 seconds.**

The span timestamps line up with the Windows event log to the second:

| IST, Oct 23 | Trace | Event log |
|---|---|---|
| 13:05:26 | 4B chat starts | |
| 13:06:05 | | system enters sleep |
| 13:37:17 | | resume, clock corrected |
| 13:37:18 | 1B chat starts | |
| 13:38:01 | 1B chat ends, row saved | |

The trace showed one more thing the event log couldn't. **Sleep didn't only make the item slow; it changed which model answered.** The 4B call was cut off the moment the laptop woke, and the 1B fallback answered instead, one second later. The trace shows *when* the call ended, not *why*. There are two likely causes:
- **Most likely:** the call's 240-second timer counted the suspended half hour and fired on wake.
- **Also possible:** the connection to Ollama didn't survive the suspend.

Either way, the model wasn't slow; the laptop slept.

A timeout like that can't tell a hung model from a suspended laptop. On a machine that sleeps, that hands work to the weaker model for no reason. It's the next fix on the list, and Sentry is how I found it.

### TabPFN: a flag, not a forecast

A "likely to stall" flag trained on stored PR history (predictor run 1). The data was harder than the model:
- **The backfill took items by *update* date,** so older PRs in it were survivors: 50-60% still open, with almost none merged within 14 days.
- **The fix:** train only on PRs opened at least 30 days into each repo's window. I found the problem by plotting merge rate by month before training.

TabPFN ties a one-line rule on accuracy, and its flag is useful; the numbers are under Prize Categories.

### Mastra, honestly

The triage call is a Mastra Agent with structured output, and the orchestration is Temporal. That's all I use Mastra for, so I don't enter its category.

## Why Does Open Innovation Matter?

Three things Nightshift does only because the model is open and runs locally:

**1. Nothing goes to a model vendor.**
- Every triage call goes to Gemma 3 through Ollama on the laptop. No prompt, diff or issue body leaves the machine for a model API.
- Items are stored in a Postgres I control (Tiger Data).
- Sentry receives an allowlisted set of metadata only (model, tokens, latency, bucket). It never receives text, and the allowlist is in [`telemetry.ts`](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/packages/core/src/telemetry.ts).

For a private repo, that is the difference between allowed and not allowed.

**2. It costs nothing per night, and that changes how it can behave.**
- All 112 decisions cost $0.00 in model calls: 131,474 tokens in and 16,469 out, all local, with zero hosted-fallback calls ([STATS.md](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/docs/STATS.md)).
- At Claude Sonnet 5.5's list price ($2 in / $10 out per million tokens, [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing), checked 2026-10-25), the same tokens would have cost **$0.43**.
- So money is not the argument at this scale. Permission is (claim 1), and so is what "free per call" lets the agent do. It can afford to be slow: a median of 92 seconds per item on a 4-core laptop. It re-reads an item every time it changes, and it can replay a whole night against a new prompt to score that prompt before it ships.

**3. The model is mine to tune, swap and fence.**
- gemma3:4b is the primary model, and gemma3:1b takes over when 4b fails. 4b answered 109 of the 112 decisions and 1b answered 3, with zero parse failures.
- Both run from Modelfile copies capped at 3 threads, so a night never takes the whole machine.
- Where the 4B model can't be trusted, code overrules it. Rules changed the model's answer on 38 of the 112 decisions. Most of those were "trivial and safe" calls on big PRs, demoted by a 40-line rule. On night 5 alone, the model called 12 items trivial; the rule overruled 10 of them, including a 717-line PR ([night 5 digest](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/docs/digests/2026-10-22-night5.md)).
- I can only do this because I can see and control every layer: the prompt, the model, and the parser in between.

## The Lazy Payoff
<!-- owner: cjp. Numbers from docs/NIGHTS.md, docs/STATS.md, docs/digests/*, docs/eval/*. -->

**What the maintainer gets instead of forty tabs.** Night 7's digest of 71 items ([digest](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/docs/digests/2026-10-24-night7.md)):

| | Items | Right, by my labels | What you do |
|---|---|---|---|
| Needs you | 40 | 40 of 40 | read it: big PRs, design calls, anything the model or a rule wasn't sure about |
| Drafted replies | 25 | 2 of 25 | read the draft, then Approve, Edit or Skip |
| Trivial and safe | 6 | 4 of 6 | a quick merge check |

When it says "needs you", it's right every time (precision 100%). But it sends only 62% of what truly needs me there (recall); the rest lands in the drafted-replies pile, mostly as false duplicates ([eval report](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/docs/eval/2026-10-25-live-nights7.md)). So the safe reading of tonight's digest is: trust the top pile, and read every draft.

The digest says "est. 113 min" for that morning. That's an **estimate** (2.5 min per item that needs you, 0.5 min per draft), and the digest labels it as one. I haven't measured my own review time, so I don't claim minutes saved.

**The runs** ([NIGHTS.md](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/docs/NIGHTS.md)):

| Run | Kind | Triaged | Parse fails | Median per item | Tokens in / out | Status |
|---|---|---|---|---|---|---|
| 5 | scheduled | 19 | 0 | 114.2s | 19,217 / 2,697 | partial (reboot, Ollama outage, my builds) |
| 7 | scheduled | 71 | 0 | 76.4s | 87,608 / 10,548 | partial (slept 7.5 h, then stopped by hand) |
| 3, 4, 6 | manual | 22 | 0 | | 24,649 / 3,224 | test runs; 6 posted 2 approved replies |

### Accuracy: it lost to doing nothing

I labelled all 71 of night 7's items myself. I went through them on Oct 24 and entered the verdicts on `/review` the next day. Night 5 isn't labelled. Here is the model, after the rules, against the dumbest possible triager, one that sends everything to the maintainer ([eval report](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/docs/eval/2026-10-25-live-nights7.md), [STATS.md](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/docs/STATS.md)):

| Night 7, n = 71 | Correct |
|---|---|
| Gemma 3 4B + rules (prompt v1) | **46 (64.8%)** |
| Baseline: always "needs a human" | **65 (91.5%)** |

That's a small sample from a busy week, on repos where most items really do need a maintainer: 65 of 71, by my labels. The always-escalate baseline is hard to beat there. Still, accuracy is the wrong number to be proud of here, and I'm not. What matters is where the model was confidently wrong:

| Bucket the model chose | Precision |
|---|---|
| Duplicate | **0 of 13** |
| Needs tests or info | 2 of 12 |
| Trivial and safe | 4 of 6 |

**Every one of the 13 duplicate calls was wrong, and they were wrong in the same way.** All of them were related, not the same ([the full list with my reasons](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/docs/STATS.md)):
- **5 were sibling PRs in a series.** One mastra series added a Word toolset, then PowerPoint, then OneDrive. One temporal series added log tagging, one PR per component.
- **8 were a different bug or fix in the same area.** For example, "cancel overwrites a finished run" against its reverse.

So duplicate search found the right neighbourhood every time, and the 4B model couldn't tell a neighbour from a duplicate. It said so with confidence up to 0.98. My citation rule passed all 13 because each call cited a real candidate. The rule checks *that* a duplicate is cited, not *whether* it's the same thing.

**Nothing was harmed.** All 13 were on partner repos, which are read-only in code, so nothing could be posted there. On a maintainer's own repo, each of those duplicate calls would have reached a human as a suggestion, not as a closed issue. That's the field-report result, and it's why the agent never acts alone.

**The other honest misses:**
- **"Trivial and safe" was the model's first bad habit, and the rule caught it.** 37 of its trivial calls were on PRs over 40 lines or of unknown size, and were demoted. Without that rule, a 4,613-line docs PR would have reached the "safe to merge" list. Two of the six that survived were still wrong; one was a dependency bump with failing CI, which the rule doesn't check yet.
- **A false duplicate** (temporal#12622) on a shared phrase. That's why keyword-only matches now need 4 shared terms covering most of the title.
- **A draft that stated something false:** the duplicate reply on #6 said #5 was "already addressed". It wasn't, and I edited the reply before approving it. This is why nothing posts without a human reading the exact text.
- **The slowest item wasn't the model.** It was the laptop sleeping for 31 minutes mid-item.

**What changes next:** prompt v2 targets **related-vs-duplicate**. Before calling a duplicate, the model must say what is *different* between the two items. That check is in the spirit of Microsoft hve-core's [backlog triage](https://microsoft.github.io/hve-core/docs/agents/backlog/triage), which judges a duplicate on several dimensions and sends ambiguous ones to a human. That is the only change, so the next night's difference can be attributed to it. The trivial over-calls are already handled by a rule, so they aren't v2's job. Like v1, v2 will be scored offline against these same 71 labelled items, and it ships only if it beats v1 and closes the gap to the baseline.

I didn't run v2 before publishing. Replaying 71 items takes 2-3 hours of Gemma on this laptop, and I'd rather publish v1 as a measured baseline than a v2 I haven't measured.

## Prize Categories
<!-- owner: cji. Only categories that pass the load-bearing test. Final list is Wasih's call. -->

- **Best Use of Gemma**: Gemma 3 (4B, with 1B fallback) does every triage call locally through Ollama.
- **Best Use of Temporal**: the night is a durable workflow on a daily schedule.
  - The laptop rebooted 40 minutes into night 5. Temporal resumed the night from its stored state when the stack came back, and nothing was lost or triaged twice.
  - On the same night the laptop slept for 31 minutes in the middle of one item, and the workflow carried on after wake.
  - When Ollama went down, the night waited for it instead of filing everything as "needs a human".
- **Best Use of Tiger Data**: Tiger is used for search, not time series.
  - Duplicate detection is a hybrid query, pgvector similarity plus Postgres full-text, over 5,543 stored items, including the `timescale/timescaledb` repo itself ([STATS.md](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/docs/STATS.md)).
  - A duplicate only counts if it cites a real earlier item that the search returned.
  - The same database holds the TabPFN training history, and it is shared by the laptop and the dashboard.
- **Best Use of Auth0 for AI Agents**: nothing reaches GitHub without a human approving it in the dashboard, where the maintainer is already reading the draft.
  - The approval is bound to a hash of the exact text shown, and a draft is never rewritten after it is approved. What gets posted is what the human read.
  - The agent's GitHub client can only read. The write client is separate and can only touch my own repo.
  - The write token comes from Token Vault at the moment of posting and is never stored. End-to-end test runs on my own repo posted two approved replies this way ([STATS.md](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/docs/STATS.md)).
- **Best Use of TabPFN**: a "likely to stall" flag for the morning digest, trained on real PR history. It is run by hand after a night (`nightshift tabpfn predict`), and so far it appears in [night 5's digest](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/docs/digests/2026-10-22-night5.md). 73% of the PRs it flags really don't merge within 14 days, against a 45% base rate. On plain accuracy it ties a one-line rule (63.1% vs 61.8%, and the interval crosses zero), so I don't claim it beats the rule ([predictor run 1](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/docs/eval/tabpfn-2026-10-24-run1.md)).
- **Best Use of Sentry**: every item is an `invoke_agent` span with a `chat` span per model attempt, carrying model, tokens and latency, and no text (an allowlist decides what leaves the laptop). The slowest item of night 5 is a 32.6-minute trace: `chat gemma3:4b` held for 31.9 minutes, then `chat gemma3:1b` answered in 43 seconds. Lined up against the Windows event log, the 4b call started at 13:05:26, the laptop slept from 13:06:05 to 13:37:17, and the 4b call was cut off at wake, so 1b started one second later. The model was never slow, and the 1b answer on that item is an artefact of the suspend, not a 4b failure. The laptop was asleep. So the post reports model time from spans, never wall-clock gaps.
- **Best Use of Render**: the dashboard is a free-tier Render web service deployed from a [`render.yaml` blueprint](https://github.com/AbdulWasih05/nightshift/blob/feat/dashboard/render.yaml), with a Deploy to Render button in the README. It reads the night's results from Tiger and posts approved replies with a token it fetches from Auth0 Token Vault; the blueprint configures no GitHub token. The model deliberately does *not* run on Render. Triage stays on the maintainer's laptop, and the hosted part is only the morning report and the approve button. That is the split that keeps contributor text away from model vendors. Live at RENDER_URL.
