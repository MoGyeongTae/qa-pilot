import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { compareResults, DEFAULT_MODELS, describeLocator, formatCode, hostKey, initialStep, isFirstScreenOnly, matchStep, mostNotable, parseCaseCache, specHash, statusChange, usableCache, type CaseCache, type CaseRunResult, type Comparable, type CrawlResult, type Diagnostic, type EnvKind, type ExecutionMode, type HealRecord, type QaSpec, type QaSuite, type StatusChange, type StepRecord, type ViewportKind } from '@qa-pilot/core';
import type { BaselineRun, CachePreview, CacheView, CaseInput, ComparisonView, DashboardView, FailureView, HealView, LatestResult, Overview, PendingHealView, PendingHealItem, ResultDetail, ResultRow, RunPoint, RunView, Settings, SiteDetail, SiteSummary, SuiteView } from '../shared/api';
import { isThemeId, type ThemeId } from '../shared/themes';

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
];

const VIEWPORTS: ViewportKind[] = ['pc', 'mobile'];
const NO_CLI = { gemini: '', agy: '', claude: '', codex: '', custom: '' };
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
  failOnHardErrors: true, selfHealingEnabled: true, defaultViewport: 'pc', headed: true, crawlDepth: 2, crawlPages: 20,
};

export interface EnvRow { id: number; site_id: number; kind: EnvKind; base_url: string; host: string }
export interface RunCaseRow { id: number; code: string; title: string; steps: string; expected: string; path: string }

/** 케이스의 최근 실행에서 나온 뷰포트별 결과 */
interface LatestRow {
  id: number; run_id: number; case_id: number; site_id: number; site_name: string; case_code: string; case_title: string; viewport: ViewportKind; status: ResultRow['status']; summary: string;
  started_at: number; execution_mode: ExecutionMode; llm_calls: number; env_kind: EnvKind; prev_status: ResultRow['status'] | null; prev_at: number | null; change: StatusChange | null;
}
interface DoneRun { id: number; site_id: number; env_kind: EnvKind; started_at: number; total: number; passed: number; failed_id: number | null; healed_id: number | null; first_id: number }
/** 대시보드의 추이에 보여 줄 완료 실행 수 */
const TREND = 5;

const ENV_ORDER = `CASE kind WHEN 'prod' THEN 0 WHEN 'staging' THEN 1 ELSE 2 END`;
/** 취소되었거나 실행 중인 기록은 비교 기준이 되지 않는다. */
const COMPLETED = `b.status NOT IN ('running', 'cancelled')`;
/**
 * 결과 r(실행 cur)의 자동 비교 기준. 리포트와 워크스페이스가 같은 기준을 쓰도록 여기서만 정한다.
 * 실행 중인 실행은 아직 이전 실행이 아니므로 빼고, 취소된 실행이라도 그 안에서 완료한 결과는 쓴다.
 */
const AUTO_BASELINE = `(
  SELECT b.id FROM run_results b JOIN test_runs t ON t.id = b.run_id
  WHERE b.case_id = r.case_id AND b.viewport = r.viewport AND ${COMPLETED} AND b.run_id < r.run_id
    AND t.site_id = cur.site_id AND t.env_kind = cur.env_kind AND t.status <> 'running' ORDER BY b.id DESC LIMIT 1)`;
/** 직접 고른 실행의 같은 케이스·뷰포트. 고를 수 있는 실행인지는 먼저 확인한다. */
const CHOSEN_BASELINE = `(
  SELECT b.id FROM run_results b WHERE b.run_id = :chosen AND b.case_id = r.case_id AND b.viewport = r.viewport AND ${COMPLETED} ORDER BY b.id DESC LIMIT 1)`;

export class Store {
  private db: Database.Database;

  constructor(file: string, private sessionAt: (siteId: number, kind: EnvKind) => number | null) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    const version = this.db.pragma('user_version', { simple: true }) as number;
    if (version > MIGRATIONS.length) throw new Error('더 새로운 버전의 QA Pilot이 만든 데이터입니다. 앱을 업데이트해 주세요.');
    this.db.transaction(() => {
      for (const m of MIGRATIONS.slice(version)) typeof m === 'string' ? this.db.exec(m) : m(this.db);
      this.db.pragma(`user_version = ${MIGRATIONS.length}`);
    })();
    // 앱이 비정상 종료되며 남은 실행을 정리한다.
    this.db.exec(`UPDATE run_results SET status = 'cancelled', summary = '앱이 종료되어 중단되었습니다.' WHERE status = 'running';
      UPDATE test_runs SET status = 'cancelled' WHERE status = 'running';`);
  }

  close() { this.db.close(); }

  private all<T>(sql: string, ...args: unknown[]) { return this.db.prepare(sql).all(...args) as T[]; }
  private one<T>(sql: string, ...args: unknown[]) { return this.db.prepare(sql).get(...args) as T | undefined; }
  private exec(sql: string, ...args: unknown[]) { return Number(this.db.prepare(sql).run(...args).lastInsertRowid); }

  // ── 설정 ──
  getSettings(): Settings {
    const row = this.one<{ value: string }>(`SELECT value FROM app_settings WHERE key = 'settings'`);
    if (!row) return structuredClone(DEFAULT_SETTINGS);
    const saved = JSON.parse(row.value) as Partial<Settings>;
    const cli = { ...DEFAULT_SETTINGS.cli, ...saved.cli };
    return {
      ...DEFAULT_SETTINGS, ...saved, models: { ...DEFAULT_SETTINGS.models, ...saved.models },
      cli: { ...cli, paths: { ...NO_CLI, ...cli.paths }, models: { ...NO_CLI, ...cli.models } },
    };
  }
  /** 고른 적이 없거나 알 수 없는 값이면 null */
  getTheme(): ThemeId | null {
    const value = this.one<{ value: string }>(`SELECT value FROM app_settings WHERE key = 'theme'`)?.value;
    return isThemeId(value) ? value : null;
  }
  saveTheme(id: ThemeId) {
    this.exec(`INSERT INTO app_settings (key, value) VALUES ('theme', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, id);
  }
  saveSettings(s: Settings) {
    this.exec(`INSERT INTO app_settings (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify(s));
  }

  // ── 사이트 ──
  listSites(): SiteSummary[] { return this.dashboard().sites; }

  /** 대시보드에 필요한 집계. 사이트가 많아도 쿼리 수는 같고, 결과의 스텝·진단 JSON은 읽지 않는다. */
  dashboard(): DashboardView {
    const latest = this.latestRows(null);
    const runs = this.doneRuns(null);
    const pendingHeals = this.pendingHeals();
    return { sites: this.summaries(null, latest, runs, pendingHeals), failures: failuresOf(latest), pendingHeals, overview: overviewOf(latest) };
  }

  private summaries(siteId: number | null, latest: Map<number, LatestRow[]>, runs: DoneRun[], heals: PendingHealItem[]): SiteSummary[] {
    const bySite = <T extends { site_id: number }>(rows: T[]) => { const m = new Map<number, T[]>(); for (const r of rows) (m.get(r.site_id) ?? m.set(r.site_id, []).get(r.site_id)!).push(r); return m; };
    const where = (column: string) => (siteId === null ? '' : `WHERE ${column} = ${Number(siteId)}`);
    const envs = bySite(this.all<EnvRow>(`SELECT * FROM site_environments ${where('site_id')} ORDER BY ${ENV_ORDER}`));
    const cases = bySite(this.all<{ site_id: number; n: number }>(`SELECT t.site_id, COUNT(*) n FROM test_cases c JOIN test_suites t ON t.id = c.suite_id ${where('t.site_id')} GROUP BY t.site_id`));
    const last = bySite(this.all<{ site_id: number; at: number }>(`SELECT site_id, MAX(started_at) at FROM test_runs ${where('site_id')} GROUP BY site_id`));
    const results = bySite([...latest.values()].map((rows) => ({ site_id: rows[0]!.site_id, rows })));
    const done = bySite(runs);
    const reviewing = new Set(heals.map((h) => h.runId));
    return this.all<{ id: number; name: string; favicon: string | null }>(`SELECT id, name, favicon FROM sites ${where('id')} ORDER BY created_at, id`).map((s) => {
      const mine = results.get(s.id) ?? [];
      const changes: SiteSummary['changes'] = {};
      for (const { rows } of mine) { const { change } = mostNotable(rows)!; if (change) changes[change] = (changes[change] ?? 0) + 1; }
      const points = (done.get(s.id) ?? []).map((r): RunPoint => ({
        runId: r.id, resultId: r.failed_id ?? r.healed_id ?? r.first_id, envKind: r.env_kind, startedAt: r.started_at, passed: r.passed, total: r.total,
        state: r.passed < r.total ? 'failed' : r.healed_id !== null || reviewing.has(r.id) ? 'healed' : 'passed',
      }));
      return {
        ...s, changes,
        envs: (envs.get(s.id) ?? []).map((e) => ({ id: e.id, kind: e.kind, url: e.base_url, sessionAt: this.sessionAt(s.id, e.kind) })),
        caseCount: cases.get(s.id)?.[0]!.n ?? 0, executed: mine.length, passed: mine.filter(({ rows }) => isPassed(rows)).length, free: mine.filter(({ rows }) => isFree(rows)).length, lastRunAt: last.get(s.id)?.[0]!.at ?? null,
        reviews: heals.filter((h) => h.siteId === s.id).length,
        runs: points, reportId: points.at(-1)?.resultId ?? lastResult(mine.flatMap(({ rows }) => rows)),
      };
    });
  }
  /** 사이트마다 최근 완료 실행 TREND회를 오래된 것부터. 취소되었거나 실행 중인 실행은 빠진다. */
  private doneRuns(siteId: number | null): DoneRun[] {
    return this.all<DoneRun>(`
      WITH done AS (
        SELECT t.id, t.site_id, t.env_kind, t.started_at, ROW_NUMBER() OVER (PARTITION BY t.site_id ORDER BY t.id DESC) n
        FROM test_runs t WHERE t.status = 'done' ${siteId === null ? '' : `AND t.site_id = ${Number(siteId)}`} AND EXISTS (SELECT 1 FROM run_results b WHERE b.run_id = t.id AND ${COMPLETED})
      )
      SELECT d.id, d.site_id, d.env_kind, d.started_at, COUNT(*) total, SUM(b.status = 'passed') passed,
        MIN(CASE WHEN b.status <> 'passed' THEN b.id END) failed_id, MIN(CASE WHEN b.execution_mode = 'self-healed' THEN b.id END) healed_id, MIN(b.id) first_id
      FROM done d JOIN run_results b ON b.run_id = d.id AND ${COMPLETED}
      WHERE d.n <= ${TREND} GROUP BY d.id ORDER BY d.id`);
  }

  private envs(siteId: number) {
    return this.all<EnvRow>(`SELECT * FROM site_environments WHERE site_id = ? ORDER BY ${ENV_ORDER}`, siteId);
  }
  getEnv(envId: number): EnvRow {
    const e = this.one<EnvRow>('SELECT * FROM site_environments WHERE id = ?', envId);
    if (!e) throw new Error('환경을 찾을 수 없습니다.');
    return e;
  }
  findEnvByHost(host: string) { return this.one<EnvRow>('SELECT * FROM site_environments WHERE host = ? ORDER BY id LIMIT 1', host); }
  defaultEnv(siteId: number): EnvRow | undefined {
    const last = this.one<{ last_env_id: number | null }>('SELECT last_env_id FROM sites WHERE id = ?', siteId)?.last_env_id;
    const envs = this.envs(siteId);
    return envs.find((e) => e.id === last) ?? envs[0];
  }

  getSite(id: number): SiteDetail {
    const rows = this.latestRows(id);
    const [summary] = this.summaries(id, rows, this.doneRuns(id), this.pendingHeals('t.site_id = ?', id));
    if (!summary) throw new Error('사이트를 찾을 수 없습니다.');
    const row = this.one<{ last_env_id: number | null; scan_json: string | null; scanned_at: number | null }>('SELECT last_env_id, scan_json, scanned_at FROM sites WHERE id = ?', id)!;
    const latest = latestOf(rows);
    const suites: SuiteView[] = this.all<{ id: number; name: string }>('SELECT id, name FROM test_suites WHERE site_id = ? ORDER BY sort, id', id).map((s) => ({
      ...s,
      cases: this.all<any>('SELECT * FROM test_cases WHERE suite_id = ? ORDER BY sort, id', s.id).map((c) => {
        return {
          id: c.id, suiteId: s.id, code: c.code, title: c.title, steps: c.steps, expected: c.expected, path: c.path, enabled: !!c.enabled,
          latest: latest.get(c.id) ?? null,
          caches: VIEWPORTS.map((v) => this.cacheView(c, v)),
        };
      }),
    }));
    const scan = row.scan_json ? (JSON.parse(row.scan_json) as Pick<CrawlResult, 'map' | 'stats'>) : null;
    return { ...summary, lastEnvId: this.defaultEnv(id)?.id ?? null, scan: scan ? { at: row.scanned_at!, ...scan.stats } : null, suites };
  }
  /**
   * 케이스별로 최근 실행의 결과와 상태 변화. 첫 행이 그 케이스의 상태다(뷰포트가 여럿이면 통과하지 못한 쪽).
   * 워크스페이스와 대시보드가 함께 쓴다. 케이스가 많아도 쿼리는 한 번이고, 기록 전체에서는 JSON 뒤에 저장된 열을 읽지 않는다.
   */
  private latestRows(siteId: number | null): Map<number, LatestRow[]> {
    const rows = this.all<Omit<LatestRow, 'change'>>(`
      SELECT x.*, s.name site_name, p.status prev_status, p.started_at prev_at FROM (
        SELECT r.id, r.run_id, r.case_id, r.case_code, r.case_title, r.viewport, r.status, r.summary, r.started_at, r.execution_mode, r.llm_calls, cur.site_id, cur.env_kind, ${AUTO_BASELINE} prev_id
        FROM (
          SELECT b.id, b.run_id, MAX(b.run_id) OVER (PARTITION BY b.case_id) last_run FROM run_results b JOIN test_runs t ON t.id = b.run_id
          WHERE ${siteId === null ? '' : `t.site_id = ${Number(siteId)} AND`} b.case_id IS NOT NULL AND ${COMPLETED}
        ) l JOIN run_results r ON r.id = l.id JOIN test_runs cur ON cur.id = r.run_id WHERE l.run_id = l.last_run
      ) x JOIN sites s ON s.id = x.site_id LEFT JOIN run_results p ON p.id = x.prev_id ORDER BY (x.status = 'passed'), x.id DESC`);
    const byCase = new Map<number, LatestRow[]>();
    for (const r of rows) {
      const row = { ...r, change: statusChange(r.status, r.prev_status) };
      const list = byCase.get(r.case_id);
      if (list) list.push(row); else byCase.set(r.case_id, [row]);
    }
    return byCase;
  }
  getScanMap(siteId: number): CrawlResult['map'] | null {
    const row = this.one<{ scan_json: string | null }>('SELECT scan_json FROM sites WHERE id = ?', siteId);
    return row?.scan_json ? (JSON.parse(row.scan_json) as Pick<CrawlResult, 'map'>).map : null;
  }

  createSite(name: string, envs: { kind: EnvKind; url: string }[], favicon: string | null = null): number {
    return this.db.transaction(() => {
      const id = this.exec('INSERT INTO sites (name, favicon, created_at) VALUES (?, ?, ?)', name, favicon, Date.now());
      for (const e of envs) this.insertEnv(id, e.kind, e.url);
      return id;
    })();
  }
  private insertEnv(siteId: number, kind: EnvKind, url: string) {
    const host = hostKey(url);
    const owner = this.findEnvByHost(host);
    if (owner && owner.site_id !== siteId) throw new Error(`${host}은(는) 이미 다른 사이트에 등록되어 있습니다.`);
    this.exec('INSERT INTO site_environments (site_id, kind, base_url, host) VALUES (?, ?, ?, ?)', siteId, kind, url, host);
  }
  /** 바뀐(호스트가 달라졌거나 삭제된) 환경의 kind 목록을 돌려준다. 호출자가 그 세션 파일을 지운다. */
  updateSite(siteId: number, name: string, envs: { kind: EnvKind; url: string }[]): EnvKind[] {
    return this.db.transaction(() => {
      const before = this.envs(siteId);
      if (!before.length && !this.one('SELECT 1 FROM sites WHERE id = ?', siteId)) throw new Error('사이트를 찾을 수 없습니다.');
      this.exec('UPDATE sites SET name = ? WHERE id = ?', name, siteId);
      const stale: EnvKind[] = [];
      for (const old of before) {
        const next = envs.find((e) => e.kind === old.kind);
        if (!next || hostKey(next.url) !== old.host) stale.push(old.kind);
        if (!next) this.exec('DELETE FROM site_environments WHERE id = ?', old.id);
      }
      for (const e of envs) {
        const old = before.find((b) => b.kind === e.kind);
        if (!old) this.insertEnv(siteId, e.kind, e.url);
        else {
          const owner = this.findEnvByHost(hostKey(e.url));
          if (owner && owner.site_id !== siteId) throw new Error(`${hostKey(e.url)}은(는) 이미 다른 사이트에 등록되어 있습니다.`);
          this.exec('UPDATE site_environments SET base_url = ?, host = ? WHERE id = ?', e.url, hostKey(e.url), old.id);
        }
      }
      return stale;
    })();
  }
  deleteSite(siteId: number): number[] {
    const runs = this.all<{ id: number }>('SELECT id FROM test_runs WHERE site_id = ?', siteId).map((r) => r.id);
    this.exec('DELETE FROM sites WHERE id = ?', siteId);
    return runs;
  }
  setLastEnv(siteId: number, envId: number) { this.exec('UPDATE sites SET last_env_id = ? WHERE id = ?', envId, siteId); }

  /** 스캔 결과를 저장한다. 등록되지 않은 도메인이면 사이트를 새로 만든다. */
  upsertScan(result: CrawlResult, baseUrl: string, kind: EnvKind): number {
    return this.db.transaction(() => {
      const existing = this.findEnvByHost(hostKey(baseUrl));
      const siteId = existing?.site_id ?? this.createSite(result.title, [{ kind, url: baseUrl }], result.favicon);
      this.exec('UPDATE sites SET scan_json = ?, scanned_at = ?, favicon = COALESCE(?, favicon) WHERE id = ?',
        JSON.stringify({ map: result.map, stats: result.stats }), Date.now(), result.favicon, siteId);
      const env = existing ?? this.findEnvByHost(hostKey(baseUrl));
      if (env) this.setLastEnv(siteId, env.id);
      return siteId;
    })();
  }

  // ── 체크리스트 ──
  nextNumber(siteId: number): number {
    const codes = this.all<{ code: string }>('SELECT c.code FROM test_cases c JOIN test_suites t ON t.id = c.suite_id WHERE t.site_id = ?', siteId);
    return Math.max(0, ...codes.map((c) => Number(/^TC-(\d+)$/.exec(c.code)?.[1] ?? 0))) + 1;
  }
  private suiteByName(siteId: number, name: string): number {
    const row = this.one<{ id: number }>('SELECT id FROM test_suites WHERE site_id = ? AND name = ?', siteId, name);
    if (row) return row.id;
    const sort = this.one<{ n: number }>('SELECT COALESCE(MAX(sort), 0) + 1 n FROM test_suites WHERE site_id = ?', siteId)!.n;
    return this.exec('INSERT INTO test_suites (site_id, name, sort) VALUES (?, ?, ?)', siteId, name, sort);
  }
  private insertCase(suiteId: number, code: string, c: CaseInput, enabled = true) {
    const sort = this.one<{ n: number }>('SELECT COALESCE(MAX(sort), 0) + 1 n FROM test_cases WHERE suite_id = ?', suiteId)!.n;
    this.exec('INSERT INTO test_cases (suite_id, code, title, steps, expected, path, enabled, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      suiteId, code, c.title, c.steps, c.expected, c.path, enabled ? 1 : 0, sort);
  }
  addCase(siteId: number, suiteId: number | null, title: string) {
    this.db.transaction(() => {
      let target = suiteId;
      if (target !== null && !this.one('SELECT 1 FROM test_suites WHERE id = ? AND site_id = ?', target, siteId)) throw new Error('그룹을 찾을 수 없습니다.');
      target ??= this.one<{ id: number }>('SELECT id FROM test_suites WHERE site_id = ? ORDER BY sort DESC LIMIT 1', siteId)?.id ?? this.suiteByName(siteId, '기본');
      this.insertCase(target, formatCode(this.nextNumber(siteId)), { title, steps: '', expected: '', path: '' });
    })();
  }
  addSuites(siteId: number, suites: QaSuite[]): number {
    return this.db.transaction(() => {
      let n = 0;
      for (const s of suites) {
        const id = this.suiteByName(siteId, s.name);
        for (const c of s.cases) { this.insertCase(id, formatCode(this.nextNumber(siteId)), c, c.enabled); n++; }
      }
      return n;
    })();
  }
  updateCase(id: number, c: CaseInput) {
    this.db.transaction(() => {
      const old = this.one<RunCaseRow>('SELECT * FROM test_cases WHERE id = ?', id);
      this.exec('UPDATE test_cases SET title = ?, steps = ?, expected = ?, path = ? WHERE id = ?', c.title, c.steps, c.expected, c.path, id);
      if (old && specHash(old) !== specHash(c)) this.exec('DELETE FROM pending_heals WHERE case_id = ?', id);
    })();
  }
  setCasesEnabled(ids: number[], enabled: boolean) {
    this.db.transaction(() => { for (const id of ids) this.exec('UPDATE test_cases SET enabled = ? WHERE id = ?', enabled ? 1 : 0, id); })();
  }
  deleteCase(id: number) {
    this.db.transaction(() => {
      const suite = this.one<{ suite_id: number }>('SELECT suite_id FROM test_cases WHERE id = ?', id)?.suite_id;
      this.exec('DELETE FROM test_cases WHERE id = ?', id);
      this.exec('DELETE FROM test_suites WHERE id = ? AND NOT EXISTS (SELECT 1 FROM test_cases WHERE suite_id = ?)', suite, suite);
    })();
  }
  exportSpec(siteId: number): QaSpec {
    const site = this.getSite(siteId);
    return { title: site.name, url: site.envs[0]?.url ?? '', suites: site.suites.map((s) => ({ name: s.name, cases: s.cases })) };
  }
  /** 같은 코드의 케이스는 내용을 갱신하고, 없는 코드는 추가한다. 파일에 없는 기존 케이스는 지우지 않는다. */
  importSpec(siteId: number, spec: QaSpec): { added: number; updated: number } {
    return this.db.transaction(() => {
      let added = 0;
      let updated = 0;
      const byCode = new Map(this.all<{ id: number; code: string }>('SELECT c.id, c.code FROM test_cases c JOIN test_suites t ON t.id = c.suite_id WHERE t.site_id = ?', siteId).map((c) => [c.code, c.id]));
      for (const s of spec.suites) {
        const suiteId = this.suiteByName(siteId, s.name);
        for (const c of s.cases) {
          const id = byCode.get(c.code);
          if (id) {
            this.updateCase(id, c);
            this.exec('UPDATE test_cases SET enabled = ?, suite_id = ? WHERE id = ?', c.enabled ? 1 : 0, suiteId, id);
            updated++;
          } else { this.insertCase(suiteId, c.code, c, c.enabled); added++; }
        }
      }
      this.exec('DELETE FROM test_suites WHERE site_id = ? AND NOT EXISTS (SELECT 1 FROM test_cases WHERE suite_id = test_suites.id)', siteId);
      return { added, updated };
    })();
  }

  // ── 스텝 캐시 ──
  private cacheRow(caseId: number, viewport: ViewportKind) {
    return this.one<{ format_version: number; spec_hash: string; steps_json: string; updated_at: number }>('SELECT * FROM cached_steps WHERE case_id = ? AND viewport = ?', caseId, viewport);
  }
  /** 손상되었거나, 모르는 버전이거나, 케이스 내용이 달라졌으면 null. */
  getCache(c: RunCaseRow, viewport: ViewportKind): CaseCache | null {
    const row = this.cacheRow(c.id, viewport);
    return row ? usableCache(readCache(row), c) : null;
  }
  /** 실행을 시작한 뒤 케이스가 수정되거나 삭제되었으면 저장하지 않고 false를 돌려준다. */
  saveCache(caseId: number, viewport: ViewportKind, cache: CaseCache): boolean {
    return this.db.transaction(() => {
      const now = this.one<RunCaseRow>('SELECT * FROM test_cases WHERE id = ?', caseId);
      if (!now || specHash(now) !== cache.specHash) return false;
      this.exec(`INSERT INTO cached_steps (case_id, viewport, format_version, spec_hash, steps_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(case_id, viewport) DO UPDATE SET format_version = excluded.format_version, spec_hash = excluded.spec_hash, steps_json = excluded.steps_json, updated_at = excluded.updated_at`,
        caseId, viewport, cache.version, cache.specHash, JSON.stringify(cache.steps), Date.now());
      // 확정 캐시가 바뀌면 이전 캐시에서 나온 제안은 의미가 없다.
      this.exec('DELETE FROM pending_heals WHERE case_id = ? AND viewport = ?', caseId, viewport);
      return true;
    })();
  }
  clearCache(caseId: number) {
    this.db.transaction(() => {
      this.exec('DELETE FROM cached_steps WHERE case_id = ?', caseId);
      this.exec('DELETE FROM pending_heals WHERE case_id = ?', caseId);
    })();
  }

  // ── 복구 제안 ──
  private healRow(caseId: number, viewport: ViewportKind) {
    return this.one<HealRow>('SELECT * FROM pending_heals WHERE case_id = ? AND viewport = ?', caseId, viewport);
  }
  /** 지금 케이스와 확정 캐시에 그대로 적용할 수 있으면 제안한 캐시, 아니면 이유. */
  private checkHeal(row: HealRow, c: RunCaseRow, current: CaseCache | null): { cache: CaseCache } | { problem: string } {
    const proposed = parseCaseCache(readCache(row));
    if (!proposed) return { problem: '복구 제안이 손상되었거나 이 버전에서 읽을 수 없는 형식이라 수락할 수 없습니다.' };
    if (proposed.specHash !== specHash(c)) return { problem: '복구 제안이 나온 뒤 케이스 내용이 바뀌어 수락할 수 없습니다. 다시 실행해 주세요.' };
    if (!current || JSON.stringify(current.steps) !== row.base_steps_json) return { problem: '복구 제안이 나온 뒤 저장된 캐시가 바뀌어 수락할 수 없습니다. 다시 실행해 주세요.' };
    return { cache: proposed };
  }
  /** base는 실행을 시작할 때의 확정 캐시다. 그동안 케이스나 캐시가 바뀌었으면 저장하지 않고 false를 돌려준다. */
  saveHeal(caseId: number, viewport: ViewportKind, resultId: number, base: CaseCache, proposed: CaseCache): boolean {
    return this.db.transaction(() => {
      const c = this.one<RunCaseRow>('SELECT * FROM test_cases WHERE id = ?', caseId);
      const row: HealRow = { result_id: resultId, format_version: proposed.version, spec_hash: proposed.specHash, base_steps_json: JSON.stringify(base.steps), steps_json: JSON.stringify(proposed.steps), created_at: Date.now() };
      if (!c || 'problem' in this.checkHeal(row, c, this.getCache(c, viewport))) return false;
      this.exec(`INSERT OR REPLACE INTO pending_heals (case_id, viewport, result_id, format_version, spec_hash, base_steps_json, steps_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        caseId, viewport, row.result_id, row.format_version, row.spec_hash, row.base_steps_json, row.steps_json, row.created_at);
      return true;
    })();
  }
  /** resultId를 주면 화면에서 본 바로 그 제안일 때만 처리한다. 그 사이 다른 실행의 제안으로 바뀌었을 수 있다. */
  private takeHeal(caseId: number, viewport: ViewportKind, resultId: number | undefined): HealRow {
    const row = this.healRow(caseId, viewport);
    if (!row) throw new Error('검토할 복구 제안이 없습니다. 이미 처리했거나 케이스·캐시가 바뀌어 정리되었습니다.');
    if (resultId !== undefined && row.result_id !== resultId) throw new Error('더 최근에 실행한 복구 제안으로 바뀌었습니다. 새 제안을 확인해 주세요.');
    this.exec('DELETE FROM pending_heals WHERE case_id = ? AND viewport = ?', caseId, viewport);
    return row;
  }
  acceptHeal(caseId: number, viewport: ViewportKind, resultId?: number) {
    this.db.transaction(() => {
      const row = this.takeHeal(caseId, viewport, resultId);
      const c = this.one<RunCaseRow>('SELECT * FROM test_cases WHERE id = ?', caseId)!;
      const checked = this.checkHeal(row, c, this.getCache(c, viewport));
      if ('problem' in checked) throw new Error(checked.problem); // 되돌려져 아무것도 바뀌지 않는다
      this.saveCache(caseId, viewport, checked.cache);
    })();
  }
  rejectHeal(caseId: number, viewport: ViewportKind, resultId?: number) {
    this.db.transaction(() => { this.takeHeal(caseId, viewport, resultId); })();
  }
  /** 지금 수락할 수 있는 제안만 보여 준다. 손상되거나 오래된 제안은 없는 것으로 다룬다. */
  private pendingHeal(c: RunCaseRow, viewport: ViewportKind): PendingHealView | null {
    const row = this.healRow(c.id, viewport);
    if (!row || 'problem' in this.checkHeal(row, c, this.getCache(c, viewport))) return null;
    const r = this.one<{ run_id: number; steps_json: string; heals_json: string | null; env_kind: EnvKind }>('SELECT r.run_id, r.steps_json, r.heals_json, t.env_kind FROM run_results r JOIN test_runs t ON t.id = r.run_id WHERE r.id = ?', row.result_id);
    const items = r ? healViews(r.heals_json, r.steps_json).items.filter((h) => h.afterText) : [];
    return r && items.length ? { resultId: row.result_id, runId: r.run_id, envKind: r.env_kind, createdAt: row.created_at, items } : null;
  }
  /** pendingHeal과 같은 조건으로 고른 목록. where는 t(그룹)와 r(결과)로 좁힌다. */
  pendingHeals(where = '1', ...args: unknown[]): PendingHealItem[] {
    return this.all<RunCaseRow & HealRow & { viewport: ViewportKind; site_id: number; site_name: string; run_id: number; env_kind: EnvKind; heals_json: string | null; cache_version: number; cache_hash: string; cache_steps: string }>(`
      SELECT c.id, c.code, c.title, c.steps, c.expected, c.path, p.*, s.id site_id, s.name site_name, r.run_id, r.heals_json, run.env_kind, k.format_version cache_version, k.spec_hash cache_hash, k.steps_json cache_steps
      FROM pending_heals p JOIN test_cases c ON c.id = p.case_id JOIN test_suites t ON t.id = c.suite_id JOIN sites s ON s.id = t.site_id
        JOIN run_results r ON r.id = p.result_id JOIN test_runs run ON run.id = r.run_id JOIN cached_steps k ON k.case_id = p.case_id AND k.viewport = p.viewport
      WHERE ${where} ORDER BY p.created_at DESC, p.result_id DESC`, ...args).flatMap((h) => {
      const cache = usableCache(readCache({ format_version: h.cache_version, spec_hash: h.cache_hash, steps_json: h.cache_steps }), h);
      if ('problem' in this.checkHeal(h, h, cache)) return [];
      const changes = readList(h.heals_json ?? '[]', isHeal).items.flatMap((x) => (x.afterText ? [{ before: x.beforeText, after: x.afterText }] : []));
      return changes.length ? [{ resultId: h.result_id, runId: h.run_id, siteId: h.site_id, siteName: h.site_name, caseCode: h.code, caseTitle: h.title, viewport: h.viewport, envKind: h.env_kind, changes }] : [];
    });
  }
  previewCache(caseId: number): CachePreview[] {
    const c = this.one<RunCaseRow>('SELECT * FROM test_cases WHERE id = ?', caseId);
    return c ? VIEWPORTS.flatMap((viewport) => {
      const cache = this.getCache(c, viewport);
      return cache ? [{ viewport, firstScreenOnly: isFirstScreenOnly(cache.steps), steps: cache.steps.map((step) => ({ step, target: step.locator ? describeLocator(step.locator) : null })) }] : [];
    }) : [];
  }
  private cacheView(c: RunCaseRow, viewport: ViewportKind): CacheView {
    const row = this.cacheRow(c.id, viewport);
    const cache = row ? usableCache(readCache(row), c) : null;
    // 지금 내용으로 통과한 최근 AI 실행이 캐시를 만들지 못했다면 그 이유를 보여 준다.
    const last = this.one<{ cache_note: string | null }>(`SELECT cache_note FROM run_results WHERE case_id = ? AND viewport = ? AND execution_mode = 'ai' AND status = 'passed' AND spec_hash = ? ORDER BY id DESC LIMIT 1`, c.id, viewport, specHash(c));
    const note = last?.cache_note ?? null;
    if (cache) return { viewport, ready: true, stepCount: cache.steps.length, updatedAt: row!.updated_at, note, heal: this.pendingHeal(c, viewport) };
    return {
      viewport, heal: null, ready: false, stepCount: 0, updatedAt: null,
      note: note ?? (!row ? '저장된 캐시가 없습니다. AI 실행이 통과하면 만듭니다.' : parseCaseCache(readCache(row)) ? '케이스 내용이 바뀌어 이전 캐시를 쓰지 않습니다.' : '저장된 캐시를 읽을 수 없습니다. AI로 다시 실행하면 새로 만듭니다.'),
    };
  }

  // ── 실행 ──
  casesForRun(siteId: number, ids: number[] | null): RunCaseRow[] {
    const rows = this.all<RunCaseRow & { enabled: number }>(`SELECT c.* FROM test_cases c JOIN test_suites t ON t.id = c.suite_id WHERE t.site_id = ? ORDER BY t.sort, t.id, c.sort, c.id`, siteId);
    return ids ? rows.filter((r) => ids.includes(r.id)) : rows.filter((r) => r.enabled);
  }
  createRun(env: EnvRow, headed: boolean, model: string): number {
    this.setLastEnv(env.site_id, env.id);
    return this.exec(`INSERT INTO test_runs (site_id, env_kind, base_url, headed, model, status, started_at) VALUES (?, ?, ?, ?, ?, 'running', ?)`,
      env.site_id, env.kind, env.base_url, headed ? 1 : 0, model, Date.now());
  }
  finishRun(runId: number, status: 'done' | 'cancelled') { this.exec('UPDATE test_runs SET status = ?, finished_at = ? WHERE id = ?', status, Date.now(), runId); }
  startResult(runId: number, c: RunCaseRow, viewport: ViewportKind, mode: ExecutionMode): number {
    return this.exec(`INSERT INTO run_results (run_id, case_id, case_code, case_title, viewport, execution_mode, spec_hash, status, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
      runId, c.id, c.code, c.title, viewport, mode, specHash(c), Date.now());
  }
  /**
   * 한 케이스의 결과와 거기서 나온 캐시·복구 제안·모델을 함께 저장한다. 도중에 실패하면 아무것도 남지 않는다.
   * base는 실행에 쓴 확정 캐시, model은 AI를 부른 캐시 실행의 모델이다. 복구 제안을 저장했으면 proposed가 true다.
   */
  recordResult({ runId, resultId, caseId, viewport, base, model, result: r }: { runId: number; resultId: number; caseId: number; viewport: ViewportKind; base: CaseCache | null; model: string | null; result: CaseRunResult }): { proposed: boolean } {
    return this.db.transaction(() => {
      const saved = !!r.cache && this.saveCache(caseId, viewport, r.cache);
      const proposed = !!base && !!r.proposedCache && this.saveHeal(caseId, viewport, resultId, base, r.proposedCache);
      this.finishResult(resultId, r, r.cache && !saved ? '실행하는 동안 케이스가 수정되어 저장하지 않았습니다.'
        : r.proposedCache && !proposed ? '실행하는 동안 케이스나 캐시가 바뀌어 복구 제안을 저장하지 않았습니다.' : (r.cacheSkipReason ?? null));
      if (model) this.setRunModel(runId, model);
      return { proposed };
    })();
  }
  private finishResult(id: number, r: CaseRunResult, cacheNote: string | null) {
    this.exec(`UPDATE run_results SET status = ?, summary = ?, ai_verdict = ?, steps_json = ?, diagnostics_json = ?, duration_ms = ?, input_tokens = ?, output_tokens = ?, llm_calls = ?, execution_mode = ?, cache_note = ?, heals_json = ?, api_count = ? WHERE id = ?`,
      r.status, r.summary, r.aiVerdict ?? null, JSON.stringify(r.steps), JSON.stringify(r.diagnostics), r.durationMs, r.usage.inputTokens, r.usage.outputTokens, r.usage.llmCalls, r.executionMode, cacheNote, r.heals ? JSON.stringify(r.heals) : null, r.apiCount ?? null, id);
  }
  private setRunModel(runId: number, model: string) { this.exec('UPDATE test_runs SET model = ? WHERE id = ?', model, runId); }

  listRuns(limit = 30): RunView[] {
    return this.all<{ id: number }>('SELECT id FROM test_runs ORDER BY id DESC LIMIT ?', limit).map((r) => this.getRun(r.id));
  }
  getRun(id: number): RunView {
    const r = this.one<any>('SELECT r.*, s.name site_name FROM test_runs r JOIN sites s ON s.id = r.site_id WHERE r.id = ?', id);
    if (!r) throw new Error('실행 기록을 찾을 수 없습니다.');
    const reviewing = new Set(this.pendingHeals('r.run_id = ?', id).map((h) => h.resultId));
    return {
      id, siteId: r.site_id, siteName: r.site_name, envKind: r.env_kind, baseUrl: r.base_url, headed: !!r.headed, status: r.status, model: r.model,
      startedAt: r.started_at, finishedAt: r.finished_at,
      results: this.all<any>('SELECT id, case_code, case_title, viewport, status, duration_ms, execution_mode, llm_calls FROM run_results WHERE run_id = ? ORDER BY id', id).map((x) => toRow(x, reviewing.has(x.id))),
    };
  }
  getResult(id: number): ResultDetail {
    const r = this.one<any>('SELECT * FROM run_results WHERE id = ?', id);
    if (!r) throw new Error('결과를 찾을 수 없습니다.');
    const c = r.case_id === null ? undefined : this.one<RunCaseRow>('SELECT * FROM test_cases WHERE id = ?', r.case_id);
    const { items: heals, damaged: healsDamaged } = healViews(r.heals_json, r.steps_json);
    const healPending = !!c && this.pendingHeal(c, r.viewport)?.resultId === id;
    const steps = readList(r.steps_json, isStep);
    const diagnostics = readList(r.diagnostics_json, isDiagnostic);
    return {
      ...toRow(r, healPending), caseId: r.case_id, heals, runId: r.run_id, summary: r.summary, aiVerdict: r.ai_verdict, steps: steps.items, diagnostics: diagnostics.items, damaged: steps.damaged || diagnostics.damaged || healsDamaged,
      initialStep: initialStep(r.status, steps.items, healPending ? heals.find((h) => h.afterText)?.stepIndex : undefined), apiCount: r.api_count,
      inputTokens: r.input_tokens, outputTokens: r.output_tokens, startedAt: r.started_at, cacheNote: r.cache_note,
    };
  }

  // ── 회귀 비교 ──
  /** 같은 사이트·환경에서 이 실행보다 먼저 끝까지 실행한 것. (사이트, 환경 종류)는 유일하므로 환경 id와 같은 뜻이고, 환경을 지워도 남는다. */
  private baselineRuns(run: { id: number; site_id: number; env_kind: EnvKind }, r: { case_id: number | null; viewport: ViewportKind }): BaselineRun[] {
    return this.all<{ runId: number; startedAt: number; passed: number; total: number; hasCase: number }>(`
      SELECT t.id runId, t.started_at startedAt, SUM(b.status = 'passed') passed, COUNT(*) total,
        MAX(b.case_id IS ? AND b.case_id IS NOT NULL AND b.viewport = ? AND ${COMPLETED}) hasCase
      FROM test_runs t JOIN run_results b ON b.run_id = t.id
      WHERE t.site_id = ? AND t.env_kind = ? AND t.id < ? AND t.status = 'done' GROUP BY t.id ORDER BY t.id DESC`, r.case_id, r.viewport, run.site_id, run.env_kind, run.id)
      .map((x) => ({ ...x, hasCase: !!x.hasCase }));
  }
  /** baselineRunId가 null이면 케이스·뷰포트별 직전 완료 결과, 아니면 그 실행의 결과와 비교한다. */
  getComparison(resultId: number, baselineRunId: number | null): ComparisonView {
    const current = this.one<any>('SELECT * FROM run_results WHERE id = ?', resultId);
    if (!current) throw new Error('결과를 찾을 수 없습니다.');
    const run = this.one<{ id: number; site_id: number; env_kind: EnvKind; base_url: string }>('SELECT * FROM test_runs WHERE id = ?', current.run_id)!;
    const runs = this.baselineRuns(run, current);
    if (baselineRunId !== null && !runs.some((x) => x.runId === baselineRunId)) throw new Error('비교 기준으로 쓸 수 없는 실행입니다. 같은 사이트·환경에서 이 실행보다 먼저 완료한 실행만 고를 수 있습니다.');
    const pairs = this.all<{ id: number; case_id: number | null; status: ResultRow['status']; base_id: number | null; base_status: ResultRow['status'] | null }>(`
      SELECT p.id, p.case_id, p.status, p.base_id, x.status base_status FROM (
        SELECT r.id, r.case_id, r.status, ${baselineRunId === null ? AUTO_BASELINE : CHOSEN_BASELINE} base_id
        FROM run_results r JOIN test_runs cur ON cur.id = r.run_id WHERE r.run_id = :run) p LEFT JOIN run_results x ON x.id = p.base_id`,
      { run: run.id, ...(baselineRunId === null ? {} : { chosen: baselineRunId }) });
    const changes: Record<number, StatusChange> = {};
    for (const p of pairs) {
      // 삭제된 케이스는 어느 과거 결과가 같은 케이스인지 알 수 없으므로 신규라고 하지 않는다.
      const change = statusChange(p.status, p.base_status ?? (baselineRunId === null && p.case_id !== null ? null : 'none'));
      if (change) changes[p.id] = change;
    }
    const baseId = pairs.find((p) => p.id === resultId)?.base_id;
    const base = baseId && current.status !== 'running' ? this.one<any>('SELECT r.*, t.base_url, t.status run_status FROM run_results r JOIN test_runs t ON t.id = r.run_id WHERE r.id = ?', baseId) : undefined;
    if (!base) return { selectedRunId: baselineRunId, runs, changes, baseline: null };
    const now = toComparable({ ...current, base_url: run.base_url });
    const before = toComparable(base);
    return {
      selectedRunId: baselineRunId, runs, changes,
      baseline: {
        ...compareResults(now, before), resultId: base.id, runId: base.run_id, status: base.status, startedAt: base.started_at, stepCount: before.steps.length, executionMode: base.execution_mode, llmCalls: base.llm_calls, runCancelled: base.run_status === 'cancelled',
        steps: now.steps.map((s) => {
          const m = matchStep(s, before.steps);
          return m && { match: m.match, index: m.step.index, title: m.step.title, url: m.step.url, screenshot: m.step.screenshot ?? null };
        }),
      },
    };
  }
  latestResultId(): number | null {
    return this.one<{ id: number }>(`SELECT id FROM run_results WHERE run_id = (SELECT MAX(run_id) FROM run_results) ORDER BY (status = 'passed'), id LIMIT 1`)?.id ?? null;
  }
}

/** 워크스페이스의 케이스별 최근 결과. 변화는 뷰포트 중 가장 중요한 것 하나다. */
function latestOf(latest: Map<number, LatestRow[]>): Map<number, LatestResult> {
  return new Map([...latest].map(([caseId, rows]) => {
    const { id, status, started_at } = rows[0]!;
    const top = mostNotable(rows)!;
    return [caseId, {
      id, status, startedAt: started_at,
      change: top.change && { kind: top.change, resultId: top.id, viewport: top.viewport, envKind: top.env_kind, baselineAt: top.prev_at },
    }];
  }));
}
/** 최근 결과가 통과가 아닌 케이스 전부. 신규 실패가 먼저고 그 안에서는 최근 것부터다. */
function failuresOf(latest: Map<number, LatestRow[]>): FailureView[] {
  return [...latest.values()].flatMap((rows): FailureView[] => {
    const failed = rows.filter((r) => r.status !== 'passed');
    const r = mostNotable(failed);
    return r ? [{
      resultId: r.id, siteId: r.site_id, siteName: r.site_name, caseCode: r.case_code, caseTitle: r.case_title, status: r.status, summary: r.summary, startedAt: r.started_at,
      envKind: r.env_kind, viewports: VIEWPORTS.filter((v) => failed.some((x) => x.viewport === v)), change: r.change, executionMode: r.execution_mode, llmCalls: r.llm_calls,
    }] : [];
  }).sort((a, b) => Number(b.change === 'new_failure') - Number(a.change === 'new_failure') || b.resultId - a.resultId);
}
/** 최근 결과가 모두 통과한 케이스인지. 통과하지 못한 행이 앞에 온다. */
const isPassed = (rows: LatestRow[]) => rows[0]!.status === 'passed';
/** 최근 결과가 모두 AI를 부르지 않은 캐시 실행인 케이스인지 */
const isFree = (rows: LatestRow[]) => rows.every((r) => r.execution_mode === 'cached' && r.llm_calls === 0);
/** 사이트 카드와 같은 케이스별 최근 결과를 모두 합한다. 증감은 최근 결과마다 직전 결과가 있는 케이스만 양쪽에서 똑같이 센다. */
function overviewOf(latest: Map<number, LatestRow[]>): Overview {
  const cases = [...latest.values()];
  const compared = cases.filter((rows) => rows.every((r) => r.prev_status !== null));
  return {
    passed: cases.filter(isPassed).length, total: cases.length, free: cases.filter(isFree).length,
    trend: compared.length ? { total: compared.length, now: compared.filter(isPassed).length, before: compared.filter((rows) => rows.every((r) => r.prev_status === 'passed')).length } : null,
  };
}
/** 가장 최근 실행에서 먼저 볼 결과. 통과하지 못한 것이 있으면 그중 첫 번째다. */
function lastResult(rows: LatestRow[]): number | null {
  const run = Math.max(...rows.map((r) => r.run_id));
  const mine = rows.filter((r) => r.run_id === run).sort((a, b) => Number(a.status === 'passed') - Number(b.status === 'passed') || a.id - b.id);
  return mine[0]?.id ?? null;
}

function toRow(r: any, healPending: boolean): ResultRow {
  return { id: r.id, caseCode: r.case_code, caseTitle: r.case_title, viewport: r.viewport, status: r.status, durationMs: r.duration_ms, executionMode: r.execution_mode, llmCalls: r.llm_calls, healPending };
}

/** 저장된 목록을 읽는다. JSON이 깨졌거나 형식이 다른 항목은 빼고 damaged로 알린다. 기록 하나 때문에 리포트 전체가 열리지 않는 일을 막는다. */
function readList<T>(json: string, valid: (v: any) => v is T): { items: T[]; damaged: boolean } {
  try {
    const all: unknown = JSON.parse(json);
    if (!Array.isArray(all)) return { items: [], damaged: true };
    const items = all.filter((v) => !!v && valid(v));
    return { items, damaged: items.length !== all.length };
  } catch {
    return { items: [], damaged: true };
  }
}
const isStep = (v: any): v is StepRecord => Number.isInteger(v.index) && typeof v.title === 'string' && typeof v.action?.type === 'string'
  && Number.isFinite(v.durationMs) && typeof v.url === 'string' && (v.status === 'ok' || v.status === 'error');
const isHeal = (v: any): v is HealRecord => Number.isInteger(v.stepIndex) && typeof v.intent === 'string' && typeof v.beforeText === 'string';
const isDiagnostic = (v: any): v is Diagnostic => typeof v.kind === 'string' && typeof v.message === 'string' && Number.isInteger(v.stepIndex);

function toComparable(r: any): Comparable {
  const diagnostics = readList(r.diagnostics_json, isDiagnostic);
  return {
    status: r.status, steps: readList(r.steps_json, isStep).items, diagnostics: diagnostics.damaged ? null : diagnostics.items, durationMs: r.duration_ms, apiCount: r.api_count,
    executionMode: r.execution_mode, llmCalls: r.llm_calls, specHash: r.spec_hash, baseUrl: r.base_url,
  };
}

interface HealRow { result_id: number; format_version: number; spec_hash: string; base_steps_json: string; steps_json: string; created_at: number }

/** 복구 기록에 그 스텝이 끝난 뒤의 스크린샷을 붙인다. 읽을 수 없는 항목은 빼고 damaged로 알린다. NULL은 복구를 시도하지 않은 것이라 손상이 아니다. */
function healViews(healsJson: string | null, stepsJson: string): { items: HealView[]; damaged: boolean } {
  const steps = readList(stepsJson, isStep).items;
  const heals = readList(healsJson ?? '[]', isHeal);
  return { damaged: heals.damaged, items: heals.items.map(({ beforeLocator: _b, afterLocator: _a, ...h }) => ({ ...h, stepShot: steps.find((s) => s.index === h.stepIndex)?.screenshot ?? null })) };
}

/** steps_json이 깨져 있으면 그대로 넘겨 검증에서 걸러지게 한다. */
function readCache(row: { format_version: number; spec_hash: string; steps_json: string }): unknown {
  try {
    return { version: row.format_version, specHash: row.spec_hash, steps: JSON.parse(row.steps_json) };
  } catch {
    return null;
  }
}
