import type Database from 'better-sqlite3';
import { CLI_PRESETS, DEFAULT_ERROR_POLICY, DEFAULT_MODELS, type EnvKind, type ExecutionMode, type ViewportKind } from '@qa-pilot/core';
import { CONNECTIONS, DRAFT_MODES, OPENAI_APIS, PROVIDERS, VIEWPORT_KINDS, type ResultStatus, type RunView, type Settings } from '../../shared/api';
import type { DbClient } from './client';

/** 스키마 변경은 배열 끝에 추가한다. 적용된 개수를 user_version으로 관리한다. */
const MIGRATIONS: (string | ((db: Database.Database) => void))[] = [
  `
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
  `,
  // v0.2 A-1: 스텝 캐시. 위의 cached_steps는 예약만 하고 한 번도 쓰지 않은 빈 테이블이라 새로 만든다.
  `
  DROP TABLE IF EXISTS cached_steps;
  CREATE TABLE cached_steps (
    case_id INTEGER NOT NULL REFERENCES test_cases(id) ON DELETE CASCADE, viewport TEXT NOT NULL,
    format_version INTEGER NOT NULL, spec_hash TEXT NOT NULL, steps_json TEXT NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY (case_id, viewport)
  );
  ALTER TABLE run_results ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'ai';
  ALTER TABLE run_results ADD COLUMN spec_hash TEXT;
  ALTER TABLE run_results ADD COLUMN cache_note TEXT;
  `,
  // v0.2 A-2: 사용자가 수락하기 전의 복구 제안. 확정 캐시(cached_steps)와 섞이지 않게 따로 둔다. 여러 번 실행해도 결과가 같다.
  (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS pending_heals (
      case_id INTEGER NOT NULL REFERENCES test_cases(id) ON DELETE CASCADE, viewport TEXT NOT NULL,
      result_id INTEGER NOT NULL REFERENCES run_results(id) ON DELETE CASCADE, format_version INTEGER NOT NULL, spec_hash TEXT NOT NULL,
      base_steps_json TEXT NOT NULL, steps_json TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (case_id, viewport)
    )`);
    const columns = db.pragma('table_info(run_results)') as { name: string }[];
    if (!columns.some((c) => c.name === 'heals_json')) db.exec('ALTER TABLE run_results ADD COLUMN heals_json TEXT');
  },
  // v0.2 A-3: 실행 중 API 요청 수. 과거 결과는 세지 않았으므로 0이 아니라 NULL로 남긴다. 여러 번 실행해도 결과가 같다.
  (db) => {
    const columns = db.pragma('table_info(run_results)') as { name: string }[];
    if (!columns.some((c) => c.name === 'api_count')) db.exec('ALTER TABLE run_results ADD COLUMN api_count INTEGER');
  },
  // v0.2 B-5: 케이스의 예상 오류 규칙, 실행을 시작할 때의 규칙, 오류 기준으로 실패한 이유. 과거 결과는 NULL이다. 여러 번 실행해도 결과가 같다.
  (db) => {
    const add = (table: string, column: string, type: string) => {
      const columns = db.pragma(`table_info(${table})`) as { name: string }[];
      if (!columns.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    };
    add('test_cases', 'expected_errors_json', "TEXT NOT NULL DEFAULT '[]'");
    add('run_results', 'expected_errors_json', 'TEXT');
    add('run_results', 'error_verdict_json', 'TEXT');
  },
];

export function migrate({ raw: db }: DbClient) {
  const version = db.pragma('user_version', { simple: true }) as number;
  if (version > MIGRATIONS.length) throw new Error('더 새로운 버전의 QA Pilot이 만든 데이터입니다. 앱을 업데이트해 주세요.');
  db.transaction(() => {
    for (const m of MIGRATIONS.slice(version)) typeof m === 'string' ? db.exec(m) : m(db);
    db.pragma(`user_version = ${MIGRATIONS.length}`);
  })();
}

export const NO_CLI = { gemini: '', agy: '', claude: '', codex: '', custom: '' };
export const DEFAULT_SETTINGS: Settings = {
  connection: 'api',
  cli: { preset: 'gemini', paths: NO_CLI, models: NO_CLI, customArgs: [] },
  provider: 'anthropic',
  models: {
    anthropic: { run: DEFAULT_MODELS.anthropic.run, draft: DEFAULT_MODELS.anthropic.draft },
    gemini: { run: DEFAULT_MODELS.gemini.run, draft: DEFAULT_MODELS.gemini.draft },
    openai: { run: DEFAULT_MODELS.openai.run, draft: DEFAULT_MODELS.openai.draft },
  },
  draftMode: 'auto', openaiBaseUrl: '', openaiApi: 'auto', maxSteps: 15, timeoutSec: 180, slowApiMs: 3000,
  ...DEFAULT_ERROR_POLICY, selfHealingEnabled: true, defaultViewport: 'pc', headed: true, crawlDepth: 2, crawlPages: 20,
};
/** 정해진 값만 쓸 수 있는 설정. 항목의 위치는 Settings와 같다. */
export const SETTING_CHOICES: Choices = {
  connection: CONNECTIONS, cli: { preset: CLI_PRESETS }, provider: PROVIDERS, draftMode: DRAFT_MODES, openaiApi: OPENAI_APIS, defaultViewport: VIEWPORT_KINDS,
};
export interface Choices { readonly [key: string]: readonly string[] | Choices }

export interface EnvRow { id: number; site_id: number; kind: EnvKind; base_url: string; host: string }
/** 저장된 케이스 가운데 실행과 캐시에 필요한 열 */
export interface RunCaseRow { id: number; code: string; title: string; steps: string; expected: string; path: string; expected_errors_json: string }
export interface CaseRow extends RunCaseRow { suite_id: number; enabled: number; sort: number }
export interface RunRow {
  id: number; site_id: number; env_kind: EnvKind; base_url: string; headed: number; model: string; status: RunView['status']; started_at: number; finished_at: number | null;
}
export interface ResultRecord {
  id: number; run_id: number; case_id: number | null; case_code: string; case_title: string; viewport: ViewportKind; status: ResultStatus; summary: string; ai_verdict: string | null;
  steps_json: string; diagnostics_json: string; duration_ms: number; input_tokens: number; output_tokens: number; llm_calls: number; started_at: number;
  execution_mode: ExecutionMode; spec_hash: string | null; cache_note: string | null; heals_json: string | null; api_count: number | null;
  /** 실행을 시작할 때의 규칙. 이 기능 전의 결과는 NULL */
  expected_errors_json: string | null; error_verdict_json: string | null;
}
export interface CacheRow { case_id: number; viewport: ViewportKind; format_version: number; spec_hash: string; steps_json: string; updated_at: number }
/** run_rules는 이 제안을 만든 실행이 쓴 예상 오류 규칙이다. */
export interface HealRow { run_rules: string | null; result_id: number; format_version: number; spec_hash: string; base_steps_json: string; steps_json: string; created_at: number }

export const ENV_ORDER = `CASE kind WHEN 'prod' THEN 0 WHEN 'staging' THEN 1 ELSE 2 END`;
/** 취소되었거나 실행 중인 기록은 비교 기준이 되지 않는다. */
export const COMPLETED = `b.status NOT IN ('running', 'cancelled')`;
/**
 * 결과 r(실행 cur)의 자동 비교 기준. 리포트와 워크스페이스가 같은 기준을 쓰도록 여기서만 정한다.
 * 실행 중인 실행은 아직 이전 실행이 아니므로 빼고, 취소된 실행이라도 그 안에서 완료한 결과는 쓴다.
 */
export const AUTO_BASELINE = `(
  SELECT b.id FROM run_results b JOIN test_runs t ON t.id = b.run_id
  WHERE b.case_id = r.case_id AND b.viewport = r.viewport AND ${COMPLETED} AND b.run_id < r.run_id
    AND t.site_id = cur.site_id AND t.env_kind = cur.env_kind AND t.status <> 'running' ORDER BY b.id DESC LIMIT 1)`;
/** 직접 고른 실행의 같은 케이스·뷰포트. 고를 수 있는 실행인지는 먼저 확인한다. */
export const CHOSEN_BASELINE = `(
  SELECT b.id FROM run_results b WHERE b.run_id = :chosen AND b.case_id = r.case_id AND b.viewport = r.viewport AND ${COMPLETED} ORDER BY b.id DESC LIMIT 1)`;
