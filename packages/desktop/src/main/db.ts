import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { DEFAULT_MODELS, formatCode, hostKey, type CaseRunResult, type CrawlResult, type EnvKind, type QaSpec, type QaSuite, type ViewportKind } from '@qa-pilot/core';
import type { CaseInput, FailureView, ResultDetail, ResultRow, RunView, Settings, SiteDetail, SiteSummary, SuiteView } from '../shared/api';
import { isThemeId, type ThemeId } from '../shared/themes';

/** 스키마 변경은 배열 끝에 추가한다. 적용된 개수를 user_version으로 관리한다. */
const MIGRATIONS = [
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
];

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
  failOnHardErrors: true, defaultViewport: 'pc', headed: true, crawlDepth: 2, crawlPages: 20,
};

export interface EnvRow { id: number; site_id: number; kind: EnvKind; base_url: string; host: string }
export interface RunCaseRow { id: number; code: string; title: string; steps: string; expected: string; path: string }

/** 같은 케이스의 결과 중 뷰포트별 최신 결과만 남긴 뷰. 케이스 상태는 그중 나쁜 쪽을 따른다. */
const LATEST = `
  SELECT * FROM (
    SELECT r.*, s.id AS sid, s.name AS site_name,
      ROW_NUMBER() OVER (PARTITION BY r.case_id ORDER BY (r.run_id) DESC, (r.status = 'passed'), r.id DESC) AS rn
    FROM run_results r JOIN test_cases c ON c.id = r.case_id JOIN test_suites t ON t.id = c.suite_id JOIN sites s ON s.id = t.site_id
    WHERE r.status NOT IN ('running', 'cancelled')
  ) WHERE rn = 1`;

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
      for (const sql of MIGRATIONS.slice(version)) this.db.exec(sql);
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
  listSites(): SiteSummary[] {
    return this.all<{ id: number }>('SELECT id FROM sites ORDER BY created_at, id').map((r) => this.summary(r.id));
  }

  private summary(id: number): SiteSummary {
    const s = this.one<{ id: number; name: string; favicon: string | null }>('SELECT id, name, favicon FROM sites WHERE id = ?', id);
    if (!s) throw new Error('사이트를 찾을 수 없습니다.');
    const cases = this.one<{ n: number }>('SELECT COUNT(*) n FROM test_cases c JOIN test_suites t ON t.id = c.suite_id WHERE t.site_id = ?', id)!.n;
    const stat = this.one<{ executed: number; passed: number | null }>(`SELECT COUNT(*) executed, SUM(status = 'passed') passed FROM (${LATEST}) WHERE sid = ?`, id)!;
    const last = this.one<{ at: number | null }>('SELECT MAX(started_at) at FROM test_runs WHERE site_id = ?', id)!;
    return {
      ...s,
      envs: this.envs(id).map((e) => ({ id: e.id, kind: e.kind, url: e.base_url, sessionAt: this.sessionAt(id, e.kind) })),
      caseCount: cases, executed: stat.executed, passed: stat.passed ?? 0, lastRunAt: last.at,
    };
  }

  private envs(siteId: number) {
    return this.all<EnvRow>(`SELECT * FROM site_environments WHERE site_id = ? ORDER BY CASE kind WHEN 'prod' THEN 0 WHEN 'staging' THEN 1 ELSE 2 END`, siteId);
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
    const summary = this.summary(id);
    const row = this.one<{ last_env_id: number | null; scan_json: string | null; scanned_at: number | null }>('SELECT last_env_id, scan_json, scanned_at FROM sites WHERE id = ?', id)!;
    const latest = new Map(this.all<{ case_id: number; id: number; status: ResultRow['status']; started_at: number }>(`SELECT * FROM (${LATEST}) WHERE sid = ?`, id).map((r) => [r.case_id, r]));
    const suites: SuiteView[] = this.all<{ id: number; name: string }>('SELECT id, name FROM test_suites WHERE site_id = ? ORDER BY sort, id', id).map((s) => ({
      ...s,
      cases: this.all<any>('SELECT * FROM test_cases WHERE suite_id = ? ORDER BY sort, id', s.id).map((c) => {
        const l = latest.get(c.id);
        return {
          id: c.id, suiteId: s.id, code: c.code, title: c.title, steps: c.steps, expected: c.expected, path: c.path, enabled: !!c.enabled,
          latest: l ? { id: l.id, status: l.status, startedAt: l.started_at } : null,
        };
      }),
    }));
    const scan = row.scan_json ? (JSON.parse(row.scan_json) as Pick<CrawlResult, 'map' | 'stats'>) : null;
    return { ...summary, lastEnvId: this.defaultEnv(id)?.id ?? null, scan: scan ? { at: row.scanned_at!, ...scan.stats } : null, suites };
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
    this.exec('UPDATE test_cases SET title = ?, steps = ?, expected = ?, path = ? WHERE id = ?', c.title, c.steps, c.expected, c.path, id);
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
  startResult(runId: number, c: RunCaseRow, viewport: ViewportKind): number {
    return this.exec(`INSERT INTO run_results (run_id, case_id, case_code, case_title, viewport, status, started_at) VALUES (?, ?, ?, ?, ?, 'running', ?)`,
      runId, c.id, c.code, c.title, viewport, Date.now());
  }
  finishResult(id: number, r: CaseRunResult) {
    this.exec(`UPDATE run_results SET status = ?, summary = ?, ai_verdict = ?, steps_json = ?, diagnostics_json = ?, duration_ms = ?, input_tokens = ?, output_tokens = ?, llm_calls = ? WHERE id = ?`,
      r.status, r.summary, r.aiVerdict ?? null, JSON.stringify(r.steps), JSON.stringify(r.diagnostics), r.durationMs, r.usage.inputTokens, r.usage.outputTokens, r.usage.llmCalls, id);
  }

  listRuns(limit = 30): RunView[] {
    return this.all<{ id: number }>('SELECT id FROM test_runs ORDER BY id DESC LIMIT ?', limit).map((r) => this.getRun(r.id));
  }
  getRun(id: number): RunView {
    const r = this.one<any>('SELECT r.*, s.name site_name FROM test_runs r JOIN sites s ON s.id = r.site_id WHERE r.id = ?', id);
    if (!r) throw new Error('실행 기록을 찾을 수 없습니다.');
    return {
      id, siteId: r.site_id, siteName: r.site_name, envKind: r.env_kind, baseUrl: r.base_url, headed: !!r.headed, status: r.status, model: r.model,
      startedAt: r.started_at, finishedAt: r.finished_at,
      results: this.all<any>('SELECT id, case_code, case_title, viewport, status, duration_ms FROM run_results WHERE run_id = ? ORDER BY id', id).map(toRow),
    };
  }
  getResult(id: number): ResultDetail {
    const r = this.one<any>('SELECT * FROM run_results WHERE id = ?', id);
    if (!r) throw new Error('결과를 찾을 수 없습니다.');
    return {
      ...toRow(r), runId: r.run_id, summary: r.summary, aiVerdict: r.ai_verdict, steps: JSON.parse(r.steps_json), diagnostics: JSON.parse(r.diagnostics_json),
      inputTokens: r.input_tokens, outputTokens: r.output_tokens, llmCalls: r.llm_calls, startedAt: r.started_at,
    };
  }
  latestResultId(): number | null {
    return this.one<{ id: number }>(`SELECT id FROM run_results WHERE run_id = (SELECT MAX(run_id) FROM run_results) ORDER BY (status = 'passed'), id LIMIT 1`)?.id ?? null;
  }
  /** 주의 필요: 케이스별 최신 결과가 통과가 아닌 것. */
  failures(limit = 5): FailureView[] {
    return this.all<any>(`SELECT * FROM (${LATEST}) WHERE status <> 'passed' ORDER BY id DESC LIMIT ?`, limit).map((r) => ({
      resultId: r.id, siteId: r.sid, siteName: r.site_name, caseCode: r.case_code, caseTitle: r.case_title, status: r.status, summary: r.summary, startedAt: r.started_at,
    }));
  }
}

function toRow(r: any): ResultRow {
  return { id: r.id, caseCode: r.case_code, caseTitle: r.case_title, viewport: r.viewport, status: r.status, durationMs: r.duration_ms };
}
