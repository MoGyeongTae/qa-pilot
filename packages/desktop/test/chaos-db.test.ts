import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { describeChaos, specHash, type CachedStep, type CaseRunResult, type CaseStatus, type ChaosReport, type Diagnostic, type ResolvedChaos } from '@qa-pilot/core';
import { Store } from '../src/main/db';
import { chaosLabel } from '../src/shared/api';

let dir: string;
let file: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qa-pilot-chaos-'));
  file = join(dir, 'test.sqlite');
  store = new Store(file, () => null);
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
const raw = <T>(f: (db: Database.Database) => T): T => { const db = new Database(file); try { return f(db); } finally { db.close(); } };
const version = () => raw((d) => d.pragma('user_version', { simple: true }));

const ERROR: ResolvedChaos = { mode: 'api_error', statusCode: 500, target: 'all_api' };
const report = (extra: Partial<ChaosReport> = {}): ChaosReport => ({
  verdict: 'defect', applied: 2, pressed: 0, findings: [{ kind: 'blank_screen', stepIndex: 1, message: '빈 화면' }], findingCount: 1, clicks: [], clickCount: 0, duplicates: [], duplicateCount: 0,
  requests: [{ stepIndex: 1, method: 'GET', path: '/api/a', status: 500 }], errorNoticeDetected: true, notes: ['참고'], ...extra,
});
const crash: Diagnostic = { kind: 'pageerror', stepIndex: 1, message: 'x is not a function', url: 'http://a/', firstParty: true };

function site(name = 'a', cases = 2) {
  const id = store.createSite(name, [{ name: 'Local', url: `http://${name}/`, production: false }]);
  for (let i = 1; i <= cases; i++) store.addCase(id, null, `${i}번 케이스`);
  return { id, cases: store.casesForRun(id, null) };
}
type Site = ReturnType<typeof site>;
/** 결과를 케이스 순서대로 저장한다. chaos를 주면 공격 실행이다. */
function play(s: Site, statuses: CaseStatus[], chaos: ResolvedChaos | null = null, extra: Partial<CaseRunResult> = {}) {
  const runId = store.createRun(store.getEnv(store.getSite(s.id).envs[0]!.id), false, 'm', chaos);
  const ids = statuses.map((status, i) => {
    const c = s.cases[i]!;
    const resultId = store.startResult(runId, c, 'pc', 'ai', { key: 'none', name: '비로그인', memo: '' });
    store.recordResult({ runId, resultId, caseId: c.id, viewport: 'pc', base: null, model: 'm', result: { status, summary: status, steps: [], diagnostics: [crash], durationMs: 1, usage: { inputTokens: 0, outputTokens: 0, llmCalls: 1 }, executionMode: 'ai', ...(chaos ? { chaos: report() } : {}), ...extra } });
    return resultId;
  });
  store.finishRun(runId, 'done');
  return { runId, ids };
}
const cacheOf = (s: Site, i: number, value: string) => ({ version: 1 as const, specHash: specHash(s.cases[i]!), steps: [
  { action: 'goto', intent: '진입', relativePath: '/' }, { action: 'click', intent: '클릭', locator: { by: 'text', value } }, { action: 'assert_text_visible', intent: '확인', value: 'x' },
] as CachedStep[] });

describe('v7 → v8', () => {
  const columns = (path: string) => { const d = new Database(path); try { return (d.pragma('table_list') as { name: string }[]).map((t) => t.name).filter((t) => !t.startsWith('sqlite_')).sort().map((t) => [t, (d.pragma(`table_info(${t})`) as { name: string }[]).map((c) => c.name).sort()]); } finally { d.close(); } };
  const rows = () => raw((d) => ['sites', 'site_environments', 'test_cases', 'app_settings', 'test_runs', 'run_results', 'cached_steps'].map((t) => d.prepare(`SELECT * FROM ${t}`).all() as Record<string, unknown>[])
    .map((list) => list.map(({ chaos_config_json: _a, chaos_report_json: _b, ...r }) => r)));
  beforeEach(() => {
    store.close();
    rmSync(file);
    raw((d) => {
      for (const f of ['v0.1', 'v0.2-a1', 'v0.2-a2', 'v0.2-a3', 'v0.2-b5', 'v0.2-b7', 'v0.2-b8']) d.exec(readFileSync(join(import.meta.dirname, `../../../fixtures/${f}-schema.sql`), 'utf8'));
      d.exec(`INSERT INTO sites (id, name, created_at) VALUES (1, 'a', 1); INSERT INTO test_suites VALUES (1, 1, 's', 1);
        INSERT INTO site_environments (site_id, env_key, name, base_url, host, production, session_key, sort) VALUES (1, 'e0123456789ab', 'QA', 'http://a/', 'a', 0, 'none', 1);
        INSERT INTO test_cases (id, suite_id, code, title, sort) VALUES (1, 1, 'TC-01', '첫', 1);
        INSERT INTO test_runs (id, site_id, env_key, env_name, base_url, headed, model, status, started_at, finished_at) VALUES (1, 1, 'e0123456789ab', 'QA', 'http://a/', 0, 'm', 'done', 1, 2);
        INSERT INTO run_results (id, run_id, case_id, case_code, case_title, viewport, status, session_key, session_name, started_at) VALUES (1, 1, 1, 'TC-01', '첫', 'pc', 'passed', 'none', '비로그인', 1)`);
    });
    expect(version()).toBe(7);
  });
  it('과거 실행은 그대로 일반 실행이고, 여러 번 옮겨도 같으며 새로 만든 DB와 표가 같다', () => {
    const before = rows();
    for (let i = 0; i < 3; i++) {
      store = new Store(file, () => null);
      expect([store.getRun(1).chaos, store.getResult(1).chaos, store.getRun(1).results[0]!.chaosApplied]).toEqual([null, null, null]);
      expect(store.dashboard().overview).toMatchObject({ passed: 1, total: 1 });
      store.close();
      expect(version()).toBe(8);
      expect(rows()).toEqual(before);
      raw((d) => d.pragma('user_version = 7'));
    }
    new Store(join(dir, 'new.sqlite'), () => null).close();
    expect(columns(file)).toEqual(columns(join(dir, 'new.sqlite')));
    store = new Store(file, () => null);
  });
  it('도중에 실패하면 먼저 만든 열까지 되돌려 v7 그대로 남고, 다음에 이어서 옮긴다', () => {
    raw((d) => d.exec('ALTER TABLE run_results RENAME TO moved'));
    expect(() => new Store(file, () => null)).toThrow();
    expect([version(), raw((d) => (d.pragma('table_info(test_runs)') as { name: string }[]).map((c) => c.name).includes('chaos_config_json'))]).toEqual([7, false]);
    raw((d) => d.exec('ALTER TABLE moved RENAME TO run_results'));
    store = new Store(file, () => null);
    expect([version(), store.getResult(1).status]).toEqual([8, 'passed']);
  });
});

describe('공격 실행은 집계와 기준에 들어가지 않는다', () => {
  /** 화면에 보이는 집계 가운데 공격 실행으로 달라지면 안 되는 것 전부 */
  const view = (s: Site) => ({ dashboard: store.dashboard(), site: store.getSite(s.id), heals: store.pendingHeals() });
  it.each<[string, CaseStatus[]]>([['실패', ['failed', 'failed']], ['통과', ['passed', 'passed']], ['검증 불가', ['blocked', 'error']]])('%s로 끝나도 대시보드와 워크스페이스가 그대로다', (_name, statuses) => {
    const s = site();
    play(s, ['passed', 'failed']);
    play(s, ['failed', 'passed']);
    const before = view(s);
    for (let i = 0; i < 6; i++) play(s, statuses, ERROR);
    expect(view(s)).toEqual(before);
  });
  it('공격만 한 사이트는 실행한 적이 없는 사이트와 같다', () => {
    const s = site();
    const before = view(s);
    play(s, ['failed', 'passed'], ERROR);
    expect(view(s)).toEqual(before);
  });
  it('설정이 손상되었어도 공격 실행이고, 진단이 손상되었으면 비워 둔다', () => {
    const s = site();
    play(s, ['passed', 'passed']);
    const before = view(s);
    const { runId, ids } = play(s, ['failed', 'failed'], ERROR);
    for (const bad of ['', '{', 'null', '{"mode":"x"}', '{"mode":"api_error","statusCode":418}']) {
      raw((d) => { d.prepare('UPDATE test_runs SET chaos_config_json = ? WHERE id = ?').run(bad, runId); d.prepare('UPDATE run_results SET chaos_report_json = ? WHERE id = ?').run(bad, ids[0]); });
      expect(store.getRun(runId)).toMatchObject({ chaos: { config: null }, results: [{ chaosApplied: null }, { chaosApplied: 2 }] });
      expect(store.getResult(ids[0]!).chaos).toEqual({ config: null, report: null });
      expect(store.listRuns()).toHaveLength(2);
      expect(view(s)).toEqual(before);
      expect(() => store.addExpectedError(ids[0]!, 0)).toThrow('예상 오류로 등록할 수 없습니다');
    }
  });
  it('진단의 일부만 손상되었으면 읽을 수 있는 것만 남긴다', () => {
    const { ids } = play(site(), ['failed'], ERROR);
    raw((d) => d.prepare('UPDATE run_results SET chaos_report_json = ?').run(JSON.stringify({ ...report(), applied: -1, findings: [null, { kind: 'x' }, ...report().findings], findingCount: 'x', clicks: 3, requests: [{ stepIndex: 1, method: 1 }], notes: [1, '참고'], extra: 1 })));
    expect(store.getResult(ids[0]!).chaos!.report).toEqual({ ...report(), applied: 0, requests: [] });
  });
  it('일반 실행의 자동 기준과 고를 수 있는 기준에 나오지 않고, 직접 지정해도 쓰지 않는다', () => {
    const s = site();
    const base = play(s, ['passed', 'passed']);
    const attack = play(s, ['failed', 'failed'], ERROR);
    const now = play(s, ['failed', 'passed']);
    const c = store.getComparison(now.ids[0]!, null);
    expect(c).toMatchObject({ baseline: { runId: base.runId }, changes: { [now.ids[0]!]: 'new_failure' } });
    expect(c.runs.map((r) => r.runId)).toEqual([base.runId]);
    expect(() => store.getComparison(now.ids[0]!, attack.runId)).toThrow('비교 기준으로 쓸 수 없는 실행입니다');
  });
  it('공격 결과는 비교하지 않고, 기준을 고르면 거부한다', () => {
    const s = site();
    const base = play(s, ['passed', 'passed']);
    const attack = play(s, ['failed', 'failed'], ERROR);
    expect(store.getComparison(attack.ids[0]!, null)).toEqual({ selectedRunId: null, runs: [], changes: {}, baseline: null });
    expect(() => store.getComparison(attack.ids[0]!, base.runId)).toThrow('비교하지 않습니다');
  });
  it('실행 기록과 리포트에서는 볼 수 있고, 리포트 메뉴는 방금 한 공격을 연다', () => {
    const s = site();
    play(s, ['passed', 'passed']);
    const { runId, ids } = play(s, ['failed', 'passed'], ERROR);
    expect(store.listRuns()[0]).toMatchObject({ id: runId, chaos: { config: ERROR }, results: [{ chaosApplied: 2, chaosPressed: 0 }, { chaosApplied: 2, chaosPressed: 0 }] });
    expect(store.getResult(ids[0]!).chaos).toEqual({ config: ERROR, report: report() });
    expect(ids).toContain(store.latestResultId());
  });
});

describe('공격 실행은 캐시, 복구 제안, 예상 오류를 바꾸지 않는다', () => {
  const saved = () => raw((d) => ['cached_steps', 'pending_heals', 'test_cases'].map((t) => d.prepare(`SELECT * FROM ${t}`).all()));
  it.each<[CaseStatus]>([['passed'], ['failed']])('%s: core가 새 캐시와 제안을 넘겨도 두 표가 그대로다', (status) => {
    const s = site();
    const { ids } = play(s, ['passed', 'passed']);
    store.saveCache(s.cases[0]!.id, 'pc', cacheOf(s, 0, 'a'));
    expect(store.saveHeal(s.cases[0]!.id, 'pc', ids[0]!, cacheOf(s, 0, 'a'), cacheOf(s, 0, 'b'))).toBe(true);
    const before = saved();
    expect([before[0]!.length, before[1]!.length]).toEqual([1, 1]);
    play(s, [status, status], ERROR, { cache: cacheOf(s, 0, 'c'), proposedCache: cacheOf(s, 0, 'd') } as Partial<CaseRunResult>);
    expect(saved()).toEqual(before);
    // 같은 내용을 일반 실행으로 저장하면 캐시가 바뀐다. 위의 비교가 헛되지 않은지 확인한다.
    play(s, ['passed'], null, { cache: cacheOf(s, 0, 'c') });
    expect(saved()).not.toEqual(before);
  });
  it('공격에서 난 오류는 예상 오류로 등록할 수 없고, 일반 실행의 오류는 등록할 수 있다', () => {
    const s = site();
    const attack = play(s, ['failed'], ERROR);
    const before = saved();
    expect(() => store.addExpectedError(attack.ids[0]!, 0)).toThrow('예상 오류로 등록할 수 없습니다');
    expect(saved()).toEqual(before);
    expect(store.addExpectedError(play(s, ['failed']).ids[0]!, 0).code).toBe('TC-01');
  });
});

describe('공격할 수 있는 환경', () => {
  const allowed = (envs: [url: string, production: boolean][]) => {
    const id = store.createSite('s', envs.map(([url, production], i) => ({ name: `E${i}`, url, production })));
    return store.getSite(id).envs.map((e) => e.chaosAllowed);
  };
  it('운영이면 막고, 같은 사이트에 같은 호스트와 포트를 운영으로 등록해 두었어도 막는다', () => {
    // http는 https로 넘어갈 수 있으므로 스킴만 다르면 같은 곳이다. 포트가 다르면 다른 환경이다.
    expect(allowed([['http://a.test/', false], ['https://a.test/', true]])).toEqual([false, false]);
    expect(allowed([['http://www.c.test:80/', false], ['https://c.test:443/', true], ['http://c.test:3000/', false], ['http://qa.c.test/', false]])).toEqual([false, false, true, true]);
    expect(allowed([['https://b.test/qa', false], ['https://www.b.test/', true], ['https://b.test:8443/', false]])).toEqual([false, false, true]);
  });
  it.each([[1], [2], [-1], ['x']])('운영 표시가 %s이면 운영으로 본다', (value) => {
    const s = site();
    raw((d) => d.prepare('UPDATE site_environments SET production = ?').run(value));
    expect(store.getSite(s.id).envs[0]!.chaosAllowed).toBe(false);
  });
  it('주소를 읽을 수 없는 운영 환경이 있으면 막고, 화면은 열린다', () => {
    const id = store.createSite('s', [{ name: 'A', url: 'http://a.test/', production: false }, { name: 'B', url: 'http://b.test/', production: true }]);
    raw((d) => d.exec("UPDATE site_environments SET base_url = '깨짐' WHERE name = 'B'"));
    expect(store.getSite(id).envs.map((e) => e.chaosAllowed)).toEqual([false, false]);
  });
});

it('화면의 공격 이름은 core의 이름과 같다', () => {
  const all: ResolvedChaos[] = [{ mode: 'double_click', intervalMs: 80, windowMs: 1500 }, ERROR, { ...ERROR, statusCode: 429 }, ...([1500, 3000, 5000] as const).map((delayMs) => ({ mode: 'api_delay' as const, delayMs, target: 'first_api' as const }))];
  expect(all.map(chaosLabel)).toEqual(all.map(describeChaos));
  expect(all.map(chaosLabel)).toEqual(['더블클릭 공격', 'HTTP 500 주입', 'HTTP 429 주입', 'API 지연 1.5s', 'API 지연 3s', 'API 지연 5s']);
});
