-- v0.2-a2-schema.sql에 이어서 적용하면 v0.2 A-3~B-4(user_version 4)의 DB가 된다.
ALTER TABLE run_results ADD COLUMN api_count INTEGER;
PRAGMA user_version = 4;
