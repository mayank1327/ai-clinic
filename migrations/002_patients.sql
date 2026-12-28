CREATE TABLE patients (
  run_id bigint NOT NULL REFERENCES pipeline_runs (run_id),
  patient_id bytea NOT NULL CHECK (octet_length(patient_id) = 32),
  birth_date date CHECK (isfinite(birth_date)),
  death_date date CHECK (isfinite(death_date)),
  gender text CHECK (gender ~ '[^[:space:]]'),

  PRIMARY KEY (run_id, patient_id),
  CONSTRAINT patient_date_order CHECK (death_date >= birth_date)
);
