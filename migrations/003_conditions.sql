CREATE TABLE conditions (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id bigint NOT NULL,
  patient_id bytea NOT NULL,
  encounter_id bytea CHECK (octet_length(encounter_id) = 32),
  code text CHECK (code ~ '[^[:space:]]'),
  description text CHECK (description ~ '[^[:space:]]'),
  start_date date CHECK (isfinite(start_date)),
  stop_date date CHECK (isfinite(stop_date)),

  FOREIGN KEY (run_id, patient_id) REFERENCES patients (run_id, patient_id),
  CONSTRAINT condition_identity CHECK (code IS NOT NULL OR description IS NOT NULL),
  CONSTRAINT condition_date_order CHECK (stop_date >= start_date)
);

CREATE INDEX conditions_by_diagnosis ON conditions (run_id, code, patient_id);
CREATE INDEX conditions_by_patient ON conditions (run_id, patient_id);
