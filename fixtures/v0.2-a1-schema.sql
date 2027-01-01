-- v0.1-schema.sql에 이어서 적용하면 v0.2 A-1(user_version 2)의 DB가 된다.
DROP TABLE IF EXISTS cached_steps;
CREATE TABLE cached_steps (
  case_id INTEGER NOT NULL REFERENCES test_cases(id) ON DELETE CASCADE, viewport TEXT NOT NULL,
  format_version INTEGER NOT NULL, spec_hash TEXT NOT NULL, steps_json TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (case_id, viewport)
);
ALTER TABLE run_results ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'ai';
ALTER TABLE run_results ADD COLUMN spec_hash TEXT;
ALTER TABLE run_results ADD COLUMN cache_note TEXT;
PRAGMA user_version = 2;
