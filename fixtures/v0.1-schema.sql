-- v0.1(f41dcaf)이 만들던 DB. 마이그레이션 시험에만 쓰며 고치지 않는다.
CREATE TABLE sites (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, favicon TEXT, scan_json TEXT, scanned_at INTEGER,
  last_env_id INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE site_environments (
  id INTEGER PRIMARY KEY, site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('local','staging','prod')), base_url TEXT NOT NULL, host TEXT NOT NULL,
  UNIQUE (site_id, kind)
);
CREATE INDEX idx_env_host ON site_environments(host);
CREATE TABLE test_suites (
  id INTEGER PRIMARY KEY, site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE, name TEXT NOT NULL, sort INTEGER NOT NULL
);
CREATE TABLE test_cases (
  id INTEGER PRIMARY KEY, suite_id INTEGER NOT NULL REFERENCES test_suites(id) ON DELETE CASCADE,
  code TEXT NOT NULL, title TEXT NOT NULL, steps TEXT NOT NULL DEFAULT '', expected TEXT NOT NULL DEFAULT '', path TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL
);
CREATE INDEX idx_case_suite ON test_cases(suite_id);
CREATE TABLE test_runs (
  id INTEGER PRIMARY KEY, site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  env_kind TEXT NOT NULL, base_url TEXT NOT NULL, headed INTEGER NOT NULL, model TEXT NOT NULL,
  status TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER
);
CREATE TABLE run_results (
  id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES test_runs(id) ON DELETE CASCADE,
  case_id INTEGER REFERENCES test_cases(id) ON DELETE SET NULL,
  case_code TEXT NOT NULL, case_title TEXT NOT NULL, viewport TEXT NOT NULL, status TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '', ai_verdict TEXT, steps_json TEXT NOT NULL DEFAULT '[]', diagnostics_json TEXT NOT NULL DEFAULT '[]',
  duration_ms INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, llm_calls INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL
);
CREATE INDEX idx_result_case ON run_results(case_id, id);
CREATE INDEX idx_result_run ON run_results(run_id);
-- v0.2 스텝 캐싱/Self-Healing 예약 테이블. v0.1에서는 읽거나 쓰지 않는다.
CREATE TABLE cached_steps (
  id INTEGER PRIMARY KEY, case_id INTEGER NOT NULL REFERENCES test_cases(id) ON DELETE CASCADE,
  env_kind TEXT NOT NULL, viewport TEXT NOT NULL, step_index INTEGER NOT NULL, action_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL, UNIQUE (case_id, env_kind, viewport, step_index)
);
CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
PRAGMA user_version = 1;
