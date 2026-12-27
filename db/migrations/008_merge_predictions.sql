-- TabPFN "likely to stall": one row per held-out evaluation, and per-night predictions that cite it.
-- The digest prints a prediction only together with the run it came from; no run row, no number.
CREATE TABLE predictor_runs (
  id                 serial PRIMARY KEY,
  trained_at         timestamptz NOT NULL DEFAULT now(),
  repos              text[] NOT NULL,
  n_train            integer NOT NULL,
  n_test             integer NOT NULL,
  test_from          timestamptz NOT NULL,
  test_to            timestamptz NOT NULL,
  accuracy           double precision NOT NULL,
  majority_accuracy  double precision NOT NULL,
  rule_accuracy      double precision NOT NULL,
  auc                double precision,
  brier              double precision NOT NULL,
  features           text[] NOT NULL,
  model              text NOT NULL,
  -- Everything the report prints (slices, ablation, bootstrap CI, embargo, exclusions, per-repo window start),
  -- so every number in docs/eval/tabpfn-*-run<id>.md has this row behind it.
  details            jsonb NOT NULL
);

CREATE TABLE merge_predictions (
  item_id     bigint NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  night_id    integer NOT NULL REFERENCES nights(id),
  run_id      integer NOT NULL REFERENCES predictor_runs(id),
  p_merge_14d double precision NOT NULL CHECK (p_merge_14d >= 0 AND p_merge_14d <= 1),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (item_id, night_id)
);
