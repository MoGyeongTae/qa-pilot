-- v0.2-b7-schema.sql에 이어서 적용하면 v0.1.0으로 배포한 B-8(user_version 7)의 DB가 된다.
ALTER TABLE run_results ADD COLUMN header_names_json TEXT;
PRAGMA user_version = 7;
