# Nightshift

The maintainer's night shift. A local agent reads your PR and issue pile overnight, buckets each item (duplicate, spam/slop, out of scope, needs tests or info, trivial and safe, needs a human), drafts a reply, and leaves you one morning digest.

**It never posts, labels, closes or merges anything without your explicit approval.** Partner repos are read-only by construction: the write allowlist is a frozen source constant (`packages/core/src/allowlist.ts`), and the collector's GitHub client rejects every non-GET request.

Runs on a laptop with Gemma 3 via Ollama. $0.00 per night in model calls. Inference is local: no prompt, diff or issue body is sent to a model vendor. Items live in a Postgres you control (local Docker or your own Tiger Data service). Sentry receives only an allowlisted set of metadata (model, tokens, latency, bucket), never text (`packages/core/src/telemetry.ts`).

> Built for the DEV Hacktoberfest Open-Source AI Challenge, Week 3 ("Slow and Steady"). Challenge window: Oct 19 to Oct 25, 2026 (PDT). Repo created 2026-10-21. Any commits after publishing are listed under "Post-deadline changes" below.

**Write-up:** DEV_URL · **Live dashboard:** https://nightshift-dashboard.onrender.com · **Demo video (1:52):** https://youtu.be/9GChWUIDg6I

## What happened when it ran

It ran read-only on `temporalio/temporal`, `timescale/timescaledb` and `mastra-ai/mastra`, plus my own repo: two scheduled nights and three manual runs. Every number below is generated from the database. Nothing here is typed by hand.

- [`docs/STATS.md`](docs/STATS.md): totals, model split, rule overrides, the "always needs a human" baseline and every duplicate call with the human verdict (`pnpm stats:update`).
- [`docs/NIGHTS.md`](docs/NIGHTS.md): one row per run (`pnpm nights:update`).
- [`docs/eval/`](docs/eval/): model buckets scored against my labels, which I decided with AI help (`pnpm eval`), and the TabPFN held-out evaluation (`pnpm nightshift tabpfn eval`).
- [`docs/digests/`](docs/digests/): the morning digests as they were written.
- [`docs/DECISIONS.md`](docs/DECISIONS.md) and [`docs/LOOP.md`](docs/LOOP.md): every cut, failure, fix and reverted change, dated.

The short version: on the 71 items I labelled (my decisions, made with AI help), the model with its rules was right 46 times. Sending everything to the maintainer would have been right 65 times. That is why nothing it says reaches GitHub without a human.

## Hosted dashboard

**Live: https://nightshift-dashboard.onrender.com.** It runs on Render's free tier, so the first load after it has been idle can take about a minute. The public page shows the aggregate numbers live from the database. The review page sits behind Auth0 and is limited to the maintainer, because it can post.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/AbdulWasih05/nightshift)

The Deploy button and [`render.yaml`](render.yaml) create one free web service. The model does not run on Render. Triage stays on the maintainer's laptop, and the hosted part is only the morning report and the approve button. Until PR #4 is merged, create the Blueprint from the `feat/dashboard` branch; the button uses the default branch.

The review page lists the night's items with bucket, evidence chips (diff size, CI, author history, duplicate candidate), the model's reasoning, and the draft, with one-tap Right/Wrong labelling and Approve / Edit / Skip / Post. Sign-in is Auth0, restricted to `ALLOWED_USERS` (Auth0 user ids) or `ALLOWED_EMAILS`. Posting uses a GitHub token fetched from **Auth0 Token Vault** at the moment you press Post; the app never stores a GitHub token. Post works only on the hard-allowlisted own repo, only after an approval of the exact text shown, and at most once per item.

Setup:
1. Create an Auth0 Regular Web Application with the Token Vault grant, a GitHub App installed only on your repo, a GitHub social connection with "Connected Accounts for Token Vault", and the My Account API authorized for the app (see [`docs/AUTH0_SETUP.md`](docs/AUTH0_SETUP.md)).
2. Deploy, then set `APP_BASE_URL` to the service URL.
3. Add that URL to the Auth0 app's Allowed Callback URLs (`<url>/auth/callback`), Allowed Logout URLs and Allowed Web Origins.

## Quick start (laptop mode)

```bash
pnpm install
cp .env.example .env            # set GITHUB_TOKEN (fine-grained PAT, own repo only)
pnpm db:up && pnpm db:migrate   # or point DATABASE_URL at a Tiger Data service
ollama pull gemma3:4b && ollama pull gemma3:1b && ollama pull nomic-embed-text
pnpm test                       # needs the local Postgres from db:up; blank TEST_DATABASE_URL to skip DB tests
```

A night, and what to do with it in the morning:

```bash
pnpm night                                  # start what is not running, then one scheduled run in 2 minutes
pnpm nightshift digest                      # the morning digest -> docs/digests/
pnpm nightshift review                      # label each item (or one tap per card on the dashboard)
pnpm eval && pnpm stats:update && pnpm nights:update
pnpm nightshift tabpfn predict              # optional: the "likely to stall" flag (sidecars/tabpfn)
```

Run one heavy thing at a time on a small laptop: no builds or test suites while a night is running.

## Post-deadline changes

None yet.
