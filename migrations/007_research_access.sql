-- The login is shared by databases in this local PostgreSQL cluster.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'clinic_research') THEN
    EXECUTE format('CREATE ROLE clinic_research LOGIN PASSWORD %L',
                   current_setting('clinic.research_password'));
    ALTER ROLE clinic_research SET default_transaction_read_only = on;
  END IF;
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO clinic_research', current_schema());
END $$;

CREATE VIEW research_dataset AS
  SELECT run_id FROM pipeline_runs WHERE active AND status = 'succeeded';

CREATE VIEW research_patients AS
  SELECT patient_id, birth_date FROM patients JOIN research_dataset USING (run_id);

CREATE VIEW research_conditions AS
  SELECT patient_id, code FROM conditions JOIN research_dataset USING (run_id);

CREATE VIEW research_medications AS
  SELECT patient_id, generic_names, start_date FROM medications JOIN research_dataset USING (run_id);

CREATE VIEW research_observations AS
  SELECT patient_id, code, observation_date, normalized_value, normalized_unit
  FROM observations JOIN research_dataset USING (run_id);

GRANT SELECT ON research_dataset, research_patients, research_conditions,
  research_medications, research_observations TO clinic_research;
