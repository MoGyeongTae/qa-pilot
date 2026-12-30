-- v0.2-a1-schema.sql에 이어서 적용하면 v0.2 A-2(user_version 3)의 DB가 된다.
CREATE TABLE pending_heals (
  case_id INTEGER NOT NULL REFERENCES test_cases(id) ON DELETE CASCADE, viewport TEXT NOT NULL,
  result_id INTEGER NOT NULL REFERENCES run_results(id) ON DELETE CASCADE, format_version INTEGER NOT NULL, spec_hash TEXT NOT NULL,
  base_steps_json TEXT NOT NULL, steps_json TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (case_id, viewport)
);
ALTER TABLE run_results ADD COLUMN heals_json TEXT;
PRAGMA user_version = 3;
