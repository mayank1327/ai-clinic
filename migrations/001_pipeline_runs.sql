-- A file's outcomes partition its input. Different rules can affect the same row.
CREATE FUNCTION valid_run_summary(summary jsonb, require_all boolean)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  files text[] := ARRAY['patients', 'conditions', 'medications', 'observations'];
  counts text[] := ARRAY['input', 'accepted', 'accepted_with_warnings', 'rejected', 'duplicate_removed'];
  stats jsonb;
  field text;
  rule record;
BEGIN
  IF jsonb_typeof(summary) <> 'object' OR summary - files <> '{}'
     OR (require_all AND NOT (summary ?& files)) THEN
    RETURN false;
  END IF;

  FOR stats IN SELECT value FROM jsonb_each(summary) LOOP
    IF jsonb_typeof(stats) <> 'object' OR NOT (stats ?& counts)
       OR stats - counts - 'rules' <> '{}' OR jsonb_typeof(stats->'rules') IS DISTINCT FROM 'object' THEN
      RETURN false;
    END IF;

    FOREACH field IN ARRAY counts LOOP
      IF jsonb_typeof(stats->field) <> 'number' OR stats->>field !~ '^[0-9]+$' THEN
        RETURN false;
      END IF;
    END LOOP;

    IF (stats->>'input')::numeric <> (stats->>'accepted')::numeric
        + (stats->>'accepted_with_warnings')::numeric + (stats->>'rejected')::numeric
        + (stats->>'duplicate_removed')::numeric THEN
      RETURN false;
    END IF;

    FOR rule IN SELECT * FROM jsonb_each(stats->'rules') LOOP
      IF rule.key !~ '^[a-z][a-z0-9_]{0,63}$' OR jsonb_typeof(rule.value) <> 'number'
         OR rule.value::text !~ '^[0-9]+$' OR rule.value::numeric > (stats->>'input')::numeric THEN
        RETURN false;
      END IF;
    END LOOP;
  END LOOP;
  RETURN true;
END;
$$;

CREATE TABLE pipeline_runs (
  run_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed')),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(started_at)),
  completed_at timestamptz,
  active boolean NOT NULL DEFAULT false,
  summary jsonb NOT NULL DEFAULT '{}',
  failure_code text CHECK (failure_code IN (
    'input_error', 'parse_error', 'validation_error', 'database_error', 'interrupted', 'internal_error'
  )),

  CONSTRAINT run_completion CHECK (
    (status = 'running') = (completed_at IS NULL)
    AND (completed_at IS NULL OR (isfinite(completed_at) AND completed_at >= started_at))
  ),
  CONSTRAINT run_failure CHECK ((status = 'failed') = (failure_code IS NOT NULL)),
  CONSTRAINT run_active CHECK (NOT active OR status = 'succeeded'),
  CONSTRAINT run_summary CHECK (valid_run_summary(summary, status = 'succeeded'))
);

CREATE UNIQUE INDEX one_active_run ON pipeline_runs (active) WHERE active;
