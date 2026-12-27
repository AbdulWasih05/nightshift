# TabPFN sidecar

Predicts whether a PR will merge within 14 days of opening, for the digest's "Likely to stall" line. It is stateless: each request carries the training rows, and the response holds P(merge) for the new rows. It receives numbers only (no titles, bodies or logins) and has no database access. `packages/core/src/tabpfn.ts` builds the matrix.

Setup (Windows, Python 3.12):

```
cd sidecars/tabpfn
py -3.12 -m venv .venv
.venv\Scripts\python -m pip install --index-url https://download.pytorch.org/whl/cpu torch
.venv\Scripts\python -m pip install -r requirements.txt
```

The first run downloads the TabPFN weights and may ask you to accept the Prior Labs licence (browser), or read `TABPFN_TOKEN` when headless. `tabpfn` is pinned to 2.2.1, whose default weights are TabPFN v2 (Apache 2.0 with attribution); later releases default to non-commercial weights.

You don't start it by hand: `pnpm nightshift tabpfn eval` and `pnpm nightshift tabpfn predict` start it from `.venv` when it is not running, and stop it afterwards. `TABPFN_URL` (default `http://127.0.0.1:8765`) points them at a sidecar that is already running.

TabPFN: Hollmann et al., "Accurate predictions on small data with a tabular foundation model", Nature 2025. https://github.com/PriorLabs/TabPFN
