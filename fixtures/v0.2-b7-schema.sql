-- v0.2-b5-schema.sql에 이어서 적용하면 v0.2 B-7(user_version 6)의 DB가 된다. 데이터를 옮기는 부분은 없으므로 행을 넣기 전에 적용한다.
DROP TABLE site_environments;
CREATE TABLE site_environments (
  id INTEGER PRIMARY KEY AUTOINCREMENT, site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  env_key TEXT NOT NULL, name TEXT NOT NULL, base_url TEXT NOT NULL, host TEXT NOT NULL,
  production INTEGER NOT NULL DEFAULT 1, session_key TEXT NOT NULL DEFAULT 'none', sort INTEGER NOT NULL,
  UNIQUE (site_id, env_key)
);
CREATE INDEX idx_env_host ON site_environments(host);
CREATE TABLE session_profiles (
  site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE, profile_key TEXT NOT NULL,
  name TEXT NOT NULL, memo TEXT NOT NULL DEFAULT '', sort INTEGER NOT NULL, PRIMARY KEY (site_id, profile_key)
);
CREATE TABLE id_floors (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
INSERT INTO id_floors VALUES ('sites', 0), ('runs', 0);
ALTER TABLE test_runs RENAME COLUMN env_kind TO env_key;
ALTER TABLE test_runs ADD COLUMN env_name TEXT NOT NULL DEFAULT '';
ALTER TABLE run_results ADD COLUMN session_key TEXT NOT NULL DEFAULT 'none';
ALTER TABLE run_results ADD COLUMN session_name TEXT;
ALTER TABLE run_results ADD COLUMN session_memo TEXT;
ALTER TABLE test_cases ADD COLUMN session_key TEXT;
ALTER TABLE test_cases ADD COLUMN session_label TEXT;
INSERT INTO app_settings (key, value) VALUES ('sessionsSince', '0');
PRAGMA user_version = 6;
