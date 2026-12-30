-- v0.2-a3-schema.sql에 이어서 적용하면 v0.2 B-5~B-6(user_version 5)의 DB가 된다.
ALTER TABLE test_cases ADD COLUMN expected_errors_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE run_results ADD COLUMN expected_errors_json TEXT;
ALTER TABLE run_results ADD COLUMN error_verdict_json TEXT;
PRAGMA user_version = 5;
