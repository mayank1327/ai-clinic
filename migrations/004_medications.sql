CREATE TABLE medications (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id bigint NOT NULL,
  patient_id bytea NOT NULL,
  encounter_id bytea CHECK (octet_length(encounter_id) = 32),
  code text CHECK (code ~ '[^[:space:]]'),
  description text CHECK (description ~ '[^[:space:]]'),
  generic_names text[],
  start_date date CHECK (isfinite(start_date)),
  stop_date date CHECK (isfinite(stop_date)),
  dispenses integer CHECK (dispenses >= 0),
  reason_code text CHECK (reason_code ~ '[^[:space:]]'),

  FOREIGN KEY (run_id, patient_id) REFERENCES patients (run_id, patient_id),
  CONSTRAINT medication_identity CHECK (code IS NOT NULL OR description IS NOT NULL),
  CONSTRAINT medication_date_order CHECK (stop_date >= start_date),
  CONSTRAINT medication_ingredients CHECK (
    cardinality(generic_names) > 0 AND array_ndims(generic_names) = 1
    AND array_position(generic_names, NULL) IS NULL
    AND array_position(generic_names, '') IS NULL
  )
);

CREATE INDEX medications_by_patient_start ON medications (run_id, patient_id, start_date);
CREATE INDEX medications_by_ingredient ON medications USING gin (generic_names);
