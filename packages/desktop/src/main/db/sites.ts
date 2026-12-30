import { describeRule, formatCode, hostKey, matchesRule, parseExpectedErrors, ruleFromDiagnostic, specHash, type CrawlResult, type EnvKind, type ExpectedErrorRule, type QaSpec, type QaSuite } from '@qa-pilot/core';
import type { CaseInput, CaseView, Settings, SiteDetail, SuiteView } from '../../shared/api';
import { isThemeId, type ThemeId } from '../../shared/themes';
import type { CacheStore } from './cache';
import { isRecord, parseJson, readDiagnostics, readRules, type DbClient } from './client';
import type { Dashboard } from './dashboard';
import { DEFAULT_SETTINGS, ENV_ORDER, SETTING_CHOICES, type CaseRow, type Choices, type EnvRow, type RunCaseRow } from './schema';

/** 설정, 사이트, 환경, 체크리스트 */
export class SiteStore {
  constructor(private db: DbClient, private cache: CacheStore, private dashboard: Dashboard) {}

  // ── 설정 ──
  /**
   * 깨졌거나, 형식이 다르거나, 고를 수 없는 값은 기본값으로 읽고 damaged로 알린다. 저장된 값은 건드리지 않는다.
   * 저장한 적이 없거나 이전 버전에 없던 항목이 빠진 것은 손상이 아니다.
   */
  readSettings(): { settings: Settings; damaged: boolean } {
    const row = this.db.one<{ value: string }>(`SELECT value FROM app_settings WHERE key = 'settings'`);
    let damaged = false;
    const settings = withDefaults(DEFAULT_SETTINGS, SETTING_CHOICES, row ? parseJson<unknown>(row.value, null) : undefined, () => { damaged = true; });
    return { settings, damaged };
  }
  /** 고른 적이 없거나 알 수 없는 값이면 null */
  getTheme(): ThemeId | null {
    const value = this.db.one<{ value: string }>(`SELECT value FROM app_settings WHERE key = 'theme'`)?.value;
    return isThemeId(value) ? value : null;
  }
  saveTheme(id: ThemeId) {
    this.db.exec(`INSERT INTO app_settings (key, value) VALUES ('theme', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, id);
  }
  saveSettings(s: Settings) {
    this.db.exec(`INSERT INTO app_settings (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify(s));
  }

  // ── 사이트 ──
  private envs(siteId: number) {
    return this.db.all<EnvRow>(`SELECT * FROM site_environments WHERE site_id = ? ORDER BY ${ENV_ORDER}`, siteId);
  }
  /** 대시보드와 같은 순서. */
  listSiteIds(): number[] { return this.db.all<{ id: number }>('SELECT id FROM sites ORDER BY created_at, id').map((s) => s.id); }
  getSiteBasic(id: number) { return this.db.one<{ id: number; name: string }>('SELECT id, name FROM sites WHERE id = ?', id); }
  getEnv(envId: number): EnvRow {
    const e = this.db.one<EnvRow>('SELECT * FROM site_environments WHERE id = ?', envId);
    if (!e) throw new Error('환경을 찾을 수 없습니다.');
    return e;
  }
  /** 등록된 환경 전부, 또는 한 사이트의 것 */
  listEnvs(siteId?: number): EnvRow[] { return siteId === undefined ? this.db.all<EnvRow>('SELECT * FROM site_environments') : this.envs(siteId); }
  findEnvByHost(host: string) { return this.db.one<EnvRow>('SELECT * FROM site_environments WHERE host = ? ORDER BY id LIMIT 1', host); }
  defaultEnv(siteId: number): EnvRow | undefined {
    const last = this.db.one<{ last_env_id: number | null }>('SELECT last_env_id FROM sites WHERE id = ?', siteId)?.last_env_id;
    const envs = this.envs(siteId);
    return envs.find((e) => e.id === last) ?? envs[0];
  }

  getSite(id: number): SiteDetail {
    const found = this.dashboard.site(id);
    if (!found) throw new Error('사이트를 찾을 수 없습니다.');
    const row = this.db.one<{ last_env_id: number | null; scan_json: string | null; scanned_at: number | null }>('SELECT last_env_id, scan_json, scanned_at FROM sites WHERE id = ?', id)!;
    const cases = this.db.all<CaseRow>('SELECT c.* FROM test_cases c JOIN test_suites t ON t.id = c.suite_id WHERE t.site_id = ? ORDER BY c.sort, c.id', id);
    const caches = this.cache.cacheViews(id, cases);
    const bySuite = new Map<number, CaseView[]>();
    for (const c of cases) {
      const { rules, damaged } = readRules(c.expected_errors_json);
      const view = {
        id: c.id, suiteId: c.suite_id, code: c.code, title: c.title, steps: c.steps, expected: c.expected, path: c.path, enabled: !!c.enabled,
        expectedErrors: rules, rulesDamaged: damaged, latest: found.latest.get(c.id) ?? null, caches: caches.get(c.id)!,
      };
      const list = bySuite.get(c.suite_id);
      if (list) list.push(view); else bySuite.set(c.suite_id, [view]);
    }
    const suites: SuiteView[] = this.db.all<{ id: number; name: string }>('SELECT id, name FROM test_suites WHERE site_id = ? ORDER BY sort, id', id).map((s) => ({ ...s, cases: bySuite.get(s.id) ?? [] }));
    const { stats } = readScan(row.scan_json);
    return { ...found.summary, lastEnvId: this.defaultEnv(id)?.id ?? null, scan: stats ? { at: row.scanned_at!, ...stats } : null, suites };
  }
  getScanMap(siteId: number): CrawlResult['map'] | null {
    const row = this.db.one<{ scan_json: string | null }>('SELECT scan_json FROM sites WHERE id = ?', siteId);
    return readScan(row?.scan_json).map;
  }

  createSite(name: string, envs: { kind: EnvKind; url: string }[], favicon: string | null = null): number {
    return this.db.transaction(() => {
      const id = this.db.exec('INSERT INTO sites (name, favicon, created_at) VALUES (?, ?, ?)', name, favicon, Date.now());
      for (const e of envs) this.insertEnv(id, e.kind, e.url);
      return id;
    })();
  }
  private insertEnv(siteId: number, kind: EnvKind, url: string) {
    const host = hostKey(url);
    const owner = this.findEnvByHost(host);
    if (owner && owner.site_id !== siteId) throw new Error(`${host}은(는) 이미 다른 사이트에 등록되어 있습니다.`);
    this.db.exec('INSERT INTO site_environments (site_id, kind, base_url, host) VALUES (?, ?, ?, ?)', siteId, kind, url, host);
  }
  /** 호스트가 달라졌거나 삭제된 환경마다 dropSession을 부른다. 세션을 지우지 못해 던지면 환경도 바꾸지 않는다. */
  updateSite(siteId: number, name: string, envs: { kind: EnvKind; url: string }[], dropSession: (kind: EnvKind) => void) {
    this.db.transaction(() => {
      const before = this.envs(siteId);
      if (!before.length && !this.db.one('SELECT 1 FROM sites WHERE id = ?', siteId)) throw new Error('사이트를 찾을 수 없습니다.');
      this.db.exec('UPDATE sites SET name = ? WHERE id = ?', name, siteId);
      const stale: EnvKind[] = [];
      for (const old of before) {
        const next = envs.find((e) => e.kind === old.kind);
        if (!next || hostKey(next.url) !== old.host) stale.push(old.kind);
        if (!next) this.db.exec('DELETE FROM site_environments WHERE id = ?', old.id);
      }
      for (const e of envs) {
        const old = before.find((b) => b.kind === e.kind);
        if (!old) this.insertEnv(siteId, e.kind, e.url);
        else {
          const owner = this.findEnvByHost(hostKey(e.url));
          if (owner && owner.site_id !== siteId) throw new Error(`${hostKey(e.url)}은(는) 이미 다른 사이트에 등록되어 있습니다.`);
          this.db.exec('UPDATE site_environments SET base_url = ?, host = ? WHERE id = ?', e.url, hostKey(e.url), old.id);
        }
      }
      for (const kind of stale) dropSession(kind);
    })();
  }
  deleteSite(siteId: number): number[] {
    const runs = this.db.all<{ id: number }>('SELECT id FROM test_runs WHERE site_id = ?', siteId).map((r) => r.id);
    this.db.exec('DELETE FROM sites WHERE id = ?', siteId);
    return runs;
  }
  setLastEnv(siteId: number, envId: number) { this.db.exec('UPDATE sites SET last_env_id = ? WHERE id = ?', envId, siteId); }

  /** 스캔 결과를 저장한다. 등록되지 않은 도메인이면 사이트를 새로 만든다. */
  upsertScan(result: CrawlResult, baseUrl: string, kind: EnvKind): number {
    return this.db.transaction(() => {
      const existing = this.findEnvByHost(hostKey(baseUrl));
      const siteId = existing?.site_id ?? this.createSite(result.title, [{ kind, url: baseUrl }], result.favicon);
      this.db.exec('UPDATE sites SET scan_json = ?, scanned_at = ?, favicon = COALESCE(?, favicon) WHERE id = ?',
        JSON.stringify({ map: result.map, stats: result.stats }), Date.now(), result.favicon, siteId);
      const env = existing ?? this.findEnvByHost(hostKey(baseUrl));
      if (env) this.setLastEnv(siteId, env.id);
      return siteId;
    })();
  }

  // ── 체크리스트 ──
  nextNumber(siteId: number): number {
    const codes = this.db.all<{ code: string }>('SELECT c.code FROM test_cases c JOIN test_suites t ON t.id = c.suite_id WHERE t.site_id = ?', siteId);
    return Math.max(0, ...codes.map((c) => Number(/^TC-(\d+)$/.exec(c.code)?.[1] ?? 0))) + 1;
  }
  private suiteByName(siteId: number, name: string): number {
    const row = this.db.one<{ id: number }>('SELECT id FROM test_suites WHERE site_id = ? AND name = ?', siteId, name);
    if (row) return row.id;
    const sort = this.db.one<{ n: number }>('SELECT COALESCE(MAX(sort), 0) + 1 n FROM test_suites WHERE site_id = ?', siteId)!.n;
    return this.db.exec('INSERT INTO test_suites (site_id, name, sort) VALUES (?, ?, ?)', siteId, name, sort);
  }
  private insertCase(suiteId: number, code: string, c: CaseInput, enabled = true) {
    const sort = this.db.one<{ n: number }>('SELECT COALESCE(MAX(sort), 0) + 1 n FROM test_cases WHERE suite_id = ?', suiteId)!.n;
    this.db.exec('INSERT INTO test_cases (suite_id, code, title, steps, expected, path, enabled, sort, expected_errors_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      suiteId, code, c.title, c.steps, c.expected, c.path, enabled ? 1 : 0, sort, JSON.stringify(parseExpectedErrors(c.expectedErrors ?? [])));
  }
  addCase(siteId: number, suiteId: number | null, title: string) {
    this.db.transaction(() => {
      let target = suiteId;
      if (target !== null && !this.db.one('SELECT 1 FROM test_suites WHERE id = ? AND site_id = ?', target, siteId)) throw new Error('그룹을 찾을 수 없습니다.');
      target ??= this.db.one<{ id: number }>('SELECT id FROM test_suites WHERE site_id = ? ORDER BY sort DESC LIMIT 1', siteId)?.id ?? this.suiteByName(siteId, '기본');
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
  /** expectedErrors가 없으면 저장된 규칙을 그대로 둔다. 손상된 규칙도 마찬가지다. */
  updateCase(id: number, c: CaseInput) {
    this.db.transaction(() => {
      const old = this.db.one<RunCaseRow>('SELECT * FROM test_cases WHERE id = ?', id);
      this.db.exec('UPDATE test_cases SET title = ?, steps = ?, expected = ?, path = ? WHERE id = ?', c.title, c.steps, c.expected, c.path, id);
      if (c.expectedErrors) this.setRules(id, c.expectedErrors);
      if (old && specHash(old) !== specHash(c)) this.db.exec('DELETE FROM pending_heals WHERE case_id = ?', id);
    })();
  }
  private setRules(caseId: number, rules: ExpectedErrorRule[]) {
    const json = JSON.stringify(parseExpectedErrors(rules));
    const old = this.db.one<{ json: string }>('SELECT expected_errors_json json FROM test_cases WHERE id = ?', caseId)?.json;
    if (old === undefined || old === json) return;
    this.db.exec('UPDATE test_cases SET expected_errors_json = ? WHERE id = ?', json, caseId);
    this.db.exec('DELETE FROM pending_heals WHERE case_id = ?', caseId);
  }
  /** 리포트의 오류 하나를 그 케이스의 지금 규칙에 더한다. index는 getResult가 돌려준 diagnostics의 위치다. */
  addExpectedError(resultId: number, index: number): { code: string; rule: string } {
    return this.db.transaction(() => {
      const r = this.db.one<{ case_id: number | null; diagnostics_json: string }>('SELECT case_id, diagnostics_json FROM run_results WHERE id = ?', resultId);
      if (!r) throw new Error('결과를 찾을 수 없습니다.');
      const c = r.case_id === null ? undefined : this.db.one<RunCaseRow>('SELECT * FROM test_cases WHERE id = ?', r.case_id);
      if (!c) throw new Error('삭제된 케이스에는 예상 오류를 추가할 수 없습니다.');
      const d = readDiagnostics(r.diagnostics_json).items[index];
      if (!d) throw new Error('오류 기록을 찾을 수 없습니다.');
      const { rules, damaged } = readRules(c.expected_errors_json);
      if (damaged) throw new Error(`${c.code}의 예상 오류 규칙이 손상되어 추가할 수 없습니다. 케이스 편집에서 먼저 다시 등록해 주세요.`);
      if (rules.some((rule) => matchesRule(rule, d))) throw new Error('이미 등록한 예상 오류입니다. 다시 실행하면 적용됩니다.');
      const rule = ruleFromDiagnostic(d);
      this.setRules(c.id, [...rules, rule]);
      return { code: c.code, rule: describeRule(rule) };
    })();
  }
  setCasesEnabled(ids: number[], enabled: boolean) {
    this.db.transaction(() => { for (const id of ids) this.db.exec('UPDATE test_cases SET enabled = ? WHERE id = ?', enabled ? 1 : 0, id); })();
  }
  deleteCase(id: number) {
    this.db.transaction(() => {
      const suite = this.db.one<{ suite_id: number }>('SELECT suite_id FROM test_cases WHERE id = ?', id)?.suite_id;
      this.db.exec('DELETE FROM test_cases WHERE id = ?', id);
      this.db.exec('DELETE FROM test_suites WHERE id = ? AND NOT EXISTS (SELECT 1 FROM test_cases WHERE suite_id = ?)', suite, suite);
    })();
  }
  exportSpec(siteId: number): QaSpec {
    const site = this.getSite(siteId);
    const damaged = site.suites.flatMap((s) => s.cases).filter((c) => c.rulesDamaged).map((c) => c.code);
    if (damaged.length) throw new Error(`예상 오류 규칙이 손상된 케이스가 있어 내보내지 않았습니다: ${damaged.join(', ')}. 케이스 편집에서 다시 등록해 주세요.`);
    return { title: site.name, url: site.envs[0]?.url ?? '', suites: site.suites.map((s) => ({ name: s.name, cases: s.cases })) };
  }
  /** 같은 코드의 케이스는 내용을 갱신하고, 없는 코드는 추가한다. 파일에 없는 기존 케이스는 지우지 않는다. */
  importSpec(siteId: number, spec: QaSpec): { added: number; updated: number } {
    return this.db.transaction(() => {
      let added = 0;
      let updated = 0;
      const byCode = new Map(this.db.all<{ id: number; code: string }>('SELECT c.id, c.code FROM test_cases c JOIN test_suites t ON t.id = c.suite_id WHERE t.site_id = ?', siteId).map((c) => [c.code, c.id]));
      for (const s of spec.suites) {
        const suiteId = this.suiteByName(siteId, s.name);
        for (const c of s.cases) {
          const id = byCode.get(c.code);
          if (id) {
            this.updateCase(id, c);
            this.db.exec('UPDATE test_cases SET enabled = ?, suite_id = ? WHERE id = ?', c.enabled ? 1 : 0, suiteId, id);
            updated++;
          } else { this.insertCase(suiteId, c.code, c, c.enabled); added++; }
        }
      }
      this.db.exec('DELETE FROM test_suites WHERE site_id = ? AND NOT EXISTS (SELECT 1 FROM test_cases WHERE suite_id = test_suites.id)', siteId);
      return { added, updated };
    })();
  }
}

/** 기본값과 형식이 같고 choices에 있는 값만 저장된 것을 쓴다. 있는 값이 그렇지 않으면 onBad를 부른다. 기본값에 없는 항목은 그대로 둔다. */
function withDefaults<T extends object>(base: T, choices: Choices, saved: unknown, onBad: () => void): T {
  const from = isRecord(saved) ? saved : {};
  if (saved !== undefined && !isRecord(saved)) onBad();
  const known = Object.entries(base).map(([key, value]) => {
    const s = from[key];
    const allowed = choices[key];
    if (isRecord(value)) return [key, withDefaults(value, isRecord(allowed) ? allowed : {}, s, onBad)];
    if (Array.isArray(value) ? Array.isArray(s) && s.every((x) => typeof x === 'string') : typeof s === typeof value && (!Array.isArray(allowed) || allowed.includes(s))) return [key, s];
    if (s !== undefined) onBad();
    return [key, Array.isArray(value) ? [...value] : value];
  });
  return { ...base, ...from, ...Object.fromEntries(known) } as T;
}

/** 스캔 기록. 읽을 수 없으면 스캔하지 않은 것으로 다룬다. */
function readScan(json: string | null | undefined): { map: CrawlResult['map'] | null; stats: CrawlResult['stats'] | null } {
  const scan = parseJson<unknown>(json, null);
  const { map, stats } = isRecord(scan) ? scan : {};
  const counted = isRecord(stats) && [stats.pages, stats.duplicatesSkipped, stats.mapChars].every(Number.isFinite) && Array.isArray(stats.failed);
  return { map: isRecord(map) && Array.isArray(map.pages) ? (map as unknown as CrawlResult['map']) : null, stats: counted ? (stats as CrawlResult['stats']) : null };
}
