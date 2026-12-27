-- Duplicate eval: one row per item per run label (e.g. setA/baseline, setA/rev1). Reports in docs/eval/v2-*.md are
-- generated from this table. Re-running a label resumes it; a new prompt revision gets a new label.
CREATE TABLE replay_items (
  id             bigserial PRIMARY KEY,
  eval_set       text NOT NULL,
  label          text NOT NULL,
  item_id        bigint NOT NULL REFERENCES items(id),
  as_of          timestamptz NOT NULL,
  original       integer,                 -- the true original for a real duplicate; NULL for a non-duplicate
  fixture        boolean NOT NULL,        -- candidate list built by hand because search no longer offers October's
  searched       integer[] NOT NULL,      -- what the as-of search really returned
  edited_after   integer[] NOT NULL,      -- this item or a candidate, if its body changed after as_of
  input          jsonb NOT NULL,          -- exactly what the first call saw
  first          jsonb NOT NULL,          -- first verdict (the v1 prompt)
  first_raw      text,
  final_bucket   text NOT NULL,
  dup_check      jsonb,
  tokens_in      integer,
  tokens_out     integer,
  latency_ms     integer NOT NULL,
  first_tokens_in  integer,
  first_tokens_out integer,
  first_latency_ms integer NOT NULL,
  first_reused   boolean NOT NULL,        -- compare-only rerun: the first verdict came from an earlier label
  compare_prompt_sha text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (eval_set, label, item_id)
);
