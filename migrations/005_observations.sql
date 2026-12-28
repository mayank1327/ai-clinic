CREATE TABLE observations (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id bigint NOT NULL,
  patient_id bytea NOT NULL,
  encounter_id bytea CHECK (octet_length(encounter_id) = 32),
  observation_date date CHECK (isfinite(observation_date)),
  code text CHECK (code ~ '[^[:space:]]'),
  description text CHECK (description ~ '[^[:space:]]'),
  value_type text NOT NULL CHECK (value_type IN ('numeric', 'text')),
  source_value numeric CHECK (source_value > '-Infinity' AND source_value < 'Infinity'),
  source_unit text CHECK (source_unit ~ '[^[:space:]]'),
  qualitative_code text CHECK (qualitative_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  normalized_value numeric CHECK (normalized_value > '-Infinity' AND normalized_value < 'Infinity'),
  normalized_unit text CHECK (normalized_unit ~ '[^[:space:]]'),

  FOREIGN KEY (run_id, patient_id) REFERENCES patients (run_id, patient_id),
  CONSTRAINT observation_identity CHECK (code IS NOT NULL OR description IS NOT NULL),
  CONSTRAINT observation_result CHECK (
    (value_type = 'numeric' AND source_value IS NOT NULL AND qualitative_code IS NULL)
    OR
    (value_type = 'text' AND qualitative_code IS NOT NULL AND source_value IS NULL)
  ),
  CONSTRAINT observation_measurement CHECK (
    (normalized_value IS NULL AND normalized_unit IS NULL)
    OR
    (value_type = 'numeric' AND source_unit IS NOT NULL
      AND normalized_value IS NOT NULL AND normalized_unit IS NOT NULL)
  )
);

CREATE INDEX observations_by_patient_date ON observations (run_id, patient_id, observation_date);
CREATE INDEX observations_by_test_value ON observations (run_id, code, normalized_value);
