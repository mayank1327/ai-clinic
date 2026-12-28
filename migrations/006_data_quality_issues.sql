CREATE TABLE data_quality_issues (
  issue_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id bigint NOT NULL REFERENCES pipeline_runs (run_id),
  source_file text NOT NULL CHECK (source_file IN (
    'patients.csv', 'conditions.csv', 'medications.csv', 'observations.csv'
  )),
  row_number bigint NOT NULL CHECK (row_number >= 2),
  field text,
  rule_code text NOT NULL,
  -- No fallback: an unknown rule produces NULL and fails the NOT NULL constraint.
  reason text GENERATED ALWAYS AS (
    CASE rule_code
      WHEN 'missing_patient' THEN 'Patient reference is missing.'
      WHEN 'unknown_patient' THEN 'Patient reference was not found in this run.'
      WHEN 'conflicting_patient' THEN 'Patient records conflict.'
      WHEN 'exact_duplicate' THEN 'The source record is repeated.'
      WHEN 'missing_value' THEN 'A field is missing.'
      WHEN 'invalid_value' THEN 'A field has an invalid value.'
      WHEN 'invalid_date' THEN 'The date is invalid.'
      WHEN 'date_order' THEN 'The end date precedes the start date.'
      WHEN 'missing_identity' THEN 'The clinical record lacks a usable code or description.'
      WHEN 'unmapped_drug' THEN 'The medication has no verified ingredient mapping.'
      WHEN 'incompatible_unit' THEN 'The unit is incompatible with the test.'
      WHEN 'unresolved_unit' THEN 'The measurement unit could not be verified.'
      WHEN 'unsafe_text' THEN 'The text is outside the approved clinical vocabulary.'
      WHEN 'date_normalized' THEN 'The timestamp was reduced to a calendar date.'
      WHEN 'drug_normalized' THEN 'The medication was mapped to generic ingredients.'
      WHEN 'unit_normalized' THEN 'The measurement was converted to the canonical unit.'
      WHEN 'category_normalized' THEN 'The result was mapped to a controlled category.'
    END
  ) STORED NOT NULL,
  action text NOT NULL CHECK (action IN ('rejected', 'duplicate_removed', 'warning', 'corrected')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(created_at)),

  CONSTRAINT issue_source_field CHECK (field IS NULL OR CASE source_file
    WHEN 'patients.csv' THEN field IN (
      'Id', 'BIRTHDATE', 'DEATHDATE', 'SSN', 'DRIVERS', 'PASSPORT', 'PREFIX', 'FIRST',
      'LAST', 'SUFFIX', 'MAIDEN', 'MARITAL', 'RACE', 'ETHNICITY', 'GENDER', 'BIRTHPLACE',
      'ADDRESS', 'CITY', 'STATE', 'COUNTY', 'ZIP', 'LAT', 'LON', 'HEALTHCARE_EXPENSES',
      'HEALTHCARE_COVERAGE'
    )
    WHEN 'conditions.csv' THEN field IN ('START', 'STOP', 'PATIENT', 'ENCOUNTER', 'CODE', 'DESCRIPTION')
    WHEN 'medications.csv' THEN field IN (
      'START', 'STOP', 'PATIENT', 'PAYER', 'ENCOUNTER', 'CODE', 'DESCRIPTION', 'BASE_COST',
      'PAYER_COVERAGE', 'DISPENSES', 'TOTALCOST', 'REASONCODE', 'REASONDESCRIPTION'
    )
    WHEN 'observations.csv' THEN field IN (
      'DATE', 'PATIENT', 'ENCOUNTER', 'CODE', 'DESCRIPTION', 'VALUE', 'UNITS', 'TYPE'
    )
  END)
);

CREATE INDEX issues_by_record ON data_quality_issues (run_id, source_file, row_number);
CREATE INDEX issues_by_rule ON data_quality_issues (run_id, rule_code);
