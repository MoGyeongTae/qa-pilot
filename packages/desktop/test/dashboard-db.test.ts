import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CachedStep, CaseRunResult, CaseStatus, EnvKind, ExecutionMode, ViewportKind } from '@qa-pilot/core';
import { specHash } from '@qa-pilot/core';
import { Store } from '../src/main/db';
import { percent } from '../src/renderer/src/util';
import { matchesFilter, type ResultFilter } from '../src/shared/api';

let dir: string;
let file: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qa-pilot-dash-'));
  file = join(dir, 'test.sqlite');
  store = new Store(file, () => null);
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
const raw = <T>(f: (db: Database.Database) => T): T => { const db = new Database(file); try { return f(db); } finally { db.close(); } };

function site(name: string, cases = 3) {
  const id = store.createSite(name, [{ kind: 'local', url: `http://${name}/` }, { kind: 'prod', url: `http://${name}.com/` }]);
  for (let i = 1; i <= cases; i++) store.addCase(id, null, `${i}번 케이스`);
  return { id, cases: store.casesForRun(id, null) };
}
type Site = ReturnType<typeof site>;
interface Item { status?: CaseStatus | 'running'; mode?: ExecutionMode; calls?: number; viewport?: ViewportKind; of?: number; extra?: Partial<CaseRunResult> }
const heal = { stepIndex: 2, intent: '클릭', beforeLocator: { by: 'text' as const, value: 'a' }, beforeText: 'link "전"', afterLocator: { by: 'text' as const, value: 'b' }, afterText: 'link "후"', reason: '' };
/** 결과를 케이스 순서대로 저장한다. of를 주면 그 케이스의 결과다. */
function play(s: Site, items: (Item | CaseStatus)[], { env = 'local' as EnvKind, status = 'done' as 'done' | 'cancelled' | null } = {}) {
  const runId = store.createRun(store.getEnv(store.getSite(s.id).envs.find((e) => e.kind === env)!.id), false, 'm');
  const ids = items.map((item, i) => {
    const { status: st = 'passed', mode = 'cached', calls = 0, viewport = 'pc', of = i, extra } = typeof item === 'string' ? { status: item } as Item : item;
    const c = s.cases[of]!;
    const resultId = store.startResult(runId, c, viewport, mode);
    if (st !== 'running') {
      store.recordResult({ runId, resultId, caseId: c.id, viewport, base: null, model: null, result: { status: st, summary: st, steps: [], diagnostics: [], durationMs: 1, usage: { inputTokens: 0, outputTokens: 0, llmCalls: calls }, executionMode: mode, ...extra } });
    }
    return resultId;
  });
  if (status) store.finishRun(runId, status);
  return { runId, ids };
}
/** 검토할 수 있는 복구 제안을 만든다. */
function propose(s: Site, of: number, resultId: number) {
  const c = s.cases[of]!;
  const cache = (value: string) => ({ version: 1 as const, specHash: specHash(c), steps: [
    { action: 'goto', intent: '진입', relativePath: '/' }, { action: 'click', intent: '클릭', locator: { by: 'text', value } }, { action: 'assert_text_visible', intent: '확인', value: 'x' },
  ] as CachedStep[] });
  expect(store.saveCache(c.id, 'pc', cache('a'))).toBe(true);
  expect(store.saveHeal(c.id, 'pc', resultId, cache('a'), cache('b'))).toBe(true);
}
const view = (s: Site) => store.dashboard().sites.find((x) => x.id === s.id)!;

describe('KPI 집계', () => {
  it('사이트마다 가장 최근의 완료 실행만 합하고, 0토큰은 AI를 부르지 않은 캐시 실행만 센다', () => {
    const a = site('a');
    const b = site('b');
    play(a, ['failed', 'failed', 'failed']);
    play(a, ['passed', { calls: 1, status: 'failed' }, { mode: 'self-healed', calls: 1 }]);
    play(b, ['passed', { mode: 'ai', calls: 2 }]);
    play(b, ['failed'], { status: 'cancelled' });
    play(b, ['failed', { status: 'running' }], { status: null });
    expect(store.dashboard().overview).toMatchObject({ sites: 2, passed: 4, total: 5, free: 2 });
  });
  it('증감은 같은 환경의 직전 완료 실행이 있는 사이트끼리만 양쪽에서 같은 집합으로 센다', () => {
    const a = site('a');
    const b = site('b');
    const c = site('c');
    play(a, ['passed', 'failed']);
    play(a, ['failed', 'failed'], { env: 'prod' });
    play(a, ['failed'], { status: 'cancelled' });
    play(a, ['passed', 'passed']);
    play(b, ['failed'], { env: 'prod' });
    play(b, ['passed', 'passed', 'passed']);
    play(c, ['failed']);
    expect(store.dashboard().overview).toEqual({ sites: 3, passed: 5, total: 6, free: 6, trend: { now: { sites: 1, passed: 2, total: 2 }, before: { sites: 1, passed: 1, total: 2 } } });
  });
  it('직전 완료 실행이 최근 5회보다 오래되어도 찾는다', () => {
    const a = site('a');
    play(a, ['failed'], { env: 'prod' });
    for (let i = 0; i < 6; i++) play(a, ['passed']);
    play(a, ['passed'], { env: 'prod' });
    expect(store.dashboard().overview.trend).toEqual({ now: { sites: 1, passed: 1, total: 1 }, before: { sites: 1, passed: 0, total: 1 } });
    expect(view(a).runs).toHaveLength(5);
  });
  it('기록이 없으면 모두 0이고 증감이 없다', () => {
    const s = site('a', 0);
    expect(store.dashboard()).toMatchObject({ failures: [], pendingHeals: [], overview: { sites: 0, passed: 0, total: 0, free: 0, trend: null } });
    expect(view(s)).toMatchObject({ caseCount: 0, executed: 0, passed: 0, lastRunAt: null, changes: {}, reviews: 0, runs: [] });
    play(s, []);
    expect(view(s).runs).toEqual([]);
  });
  it.each([[0, 0, 0], [0, 5, 0], [5, 5, 100], [2999, 3000, 99.9], [1, 3000, 0.1], [21, 26, 80.8], [2, 3, 66.7]])('%d/%d은 %d%%로 보인다', (n, total, want) => {
    expect(percent(n, total)).toBe(want);
  });
  it('정수로 보일 때도 100%와 0%로 올리거나 내리지 않는다', () => {
    expect([percent(299, 300, 0), percent(1, 300, 0), percent(3, 4, 0), percent(4, 4, 0)]).toEqual([99, 1, 75, 100]);
  });
});

describe('사이트 카드', () => {
  it('추이는 완료 실행 최대 5회를 오래된 것부터 담고 취소·실행 중을 뺀다', () => {
    const s = site('a');
    const one = play(s, ['passed']);
    const two = play(s, ['passed', 'blocked', 'failed']);
    play(s, ['cancelled'], { status: 'cancelled' });
    play(s, [{ status: 'running' }], { status: null });
    expect(view(s).runs).toMatchObject([
      { runId: one.runId, resultId: one.ids[0], state: 'passed', passed: 1, total: 1, free: 1, envKind: 'local' },
      { runId: two.runId, resultId: two.ids[1], state: 'failed', passed: 1, total: 3 },
    ]);
    const healed = play(s, [{ mode: 'self-healed', calls: 1 }]);
    const rest = [play(s, ['passed']), play(s, [{ mode: 'self-healed', calls: 1 }, 'error']), play(s, ['passed'])];
    expect(view(s).runs.map((r) => [r.runId, r.state])).toEqual([[two.runId, 'failed'], [healed.runId, 'healed'], [rest[0]!.runId, 'passed'], [rest[1]!.runId, 'failed'], [rest[2]!.runId, 'passed']]);
  });
  it('변화 건수는 워크스페이스의 케이스별 변화와 같다', () => {
    const s = site('a', 5);
    play(s, ['passed', 'failed', 'failed', 'passed']);
    play(s, ['failed', 'passed', 'timeout', 'passed', 'passed']);
    const kinds = store.getSite(s.id).suites.flatMap((x) => x.cases).map((c) => c.latest?.change?.kind ?? null);
    expect(kinds).toEqual(['new_failure', 'now_passing', 'still_failing', null, 'first']);
    expect(view(s)).toMatchObject({ changes: { new_failure: 1, now_passing: 1, still_failing: 1, first: 1 }, executed: 5, passed: 3 });
    const { suites: _s, scan: _c, lastEnvId: _e, ...summary } = store.getSite(s.id);
    expect(summary).toEqual(view(s));
  });
});

describe('확인할 실패', () => {
  it('신규 실패가 먼저고 지속 실패도 빠지지 않는다. 사이트 카드의 건수와 맞는다', () => {
    const a = site('a');
    const b = site('b');
    play(a, ['passed', 'failed', 'passed']);
    const now = play(a, ['failed', { status: 'blocked', mode: 'ai', calls: 3 }, 'passed']);
    const other = play(b, ['error']);
    const { failures, sites } = store.dashboard();
    expect(failures.map((f) => [f.resultId, f.change, f.status])).toEqual([[now.ids[0], 'new_failure', 'failed'], [other.ids[0], 'first', 'error'], [now.ids[1], 'still_failing', 'blocked']]);
    expect(failures[2]).toMatchObject({ siteName: 'a', caseCode: 'TC-02', envKind: 'local', viewports: ['pc'], executionMode: 'ai', llmCalls: 3 });
    expect(failures).toHaveLength(sites.reduce((n, s) => n + s.executed - s.passed, 0));
    for (const f of failures) expect(store.getComparison(f.resultId, null).changes[f.resultId]).toBe(f.change);
  });
  it('여러 화면에서 실패하면 한 항목으로 묶고 신규 실패한 화면을 연다', () => {
    const s = site('a');
    play(s, ['passed', { of: 0, viewport: 'mobile', status: 'failed' }]);
    const now = play(s, ['failed', { of: 0, viewport: 'mobile', status: 'failed' }]);
    expect(store.dashboard().failures).toMatchObject([{ resultId: now.ids[0], change: 'new_failure', viewports: ['pc', 'mobile'] }]);
    const mixed = play(s, ['passed', { of: 0, viewport: 'mobile', status: 'failed' }]);
    expect(store.dashboard().failures).toMatchObject([{ resultId: mixed.ids[1], change: 'still_failing', viewports: ['mobile'] }]);
  });
  it('다시 통과했거나 삭제된 케이스는 빠지고, 완료 실행의 통과율은 기록 그대로다', () => {
    const s = site('a');
    play(s, ['failed', 'failed', 'failed']);
    play(s, ['passed']);
    store.deleteCase(s.cases[1]!.id);
    expect(store.dashboard().failures.map((f) => f.caseCode)).toEqual(['TC-03']);
    expect(view(s)).toMatchObject({ caseCount: 2, executed: 2, passed: 1, runs: [{ passed: 0, total: 3 }, { passed: 1, total: 1 }] });
  });
});

describe('자가복구 검토 대기', () => {
  const setup = () => {
    const s = site('a');
    const run = play(s, [{ mode: 'self-healed', calls: 1, extra: { heals: [heal, { ...heal, stepIndex: 3, afterText: undefined }] as never } }, 'passed']);
    propose(s, 0, run.ids[0]!);
    return { s, run };
  };
  it('로케이터 요약과 이동할 결과를 주고, 추이·사이트·실행의 건수에 반영한다', () => {
    const { s, run } = setup();
    expect(store.dashboard().pendingHeals).toEqual([{ resultId: run.ids[0], runId: run.runId, siteId: s.id, siteName: 'a', caseCode: 'TC-01', caseTitle: '1번 케이스', viewport: 'pc', envKind: 'local', changes: [{ before: 'link "전"', after: 'link "후"' }] }]);
    expect(view(s)).toMatchObject({ reviews: 1, runs: [{ state: 'healed' }] });
    expect(store.getRun(run.runId).results.map((r) => [r.healPending, r.llmCalls])).toEqual([[true, 1], [false, 0]]);
    store.rejectHeal(s.cases[0]!.id, 'pc');
    expect([store.dashboard().pendingHeals, view(s).reviews, store.getRun(run.runId).results[0]!.healPending]).toEqual([[], 0, false]);
  });
  it('케이스나 캐시가 바뀌어 수락할 수 없는 제안은 세지 않는다', () => {
    const { s } = setup();
    raw((d) => d.exec("UPDATE cached_steps SET steps_json = '[]'"));
    expect([store.dashboard().pendingHeals, view(s).reviews]).toEqual([[], 0]);
  });
  it.each(['{깨짐', 'null', '[null]', '{}'])('저장된 JSON이 %s여도 대시보드가 열린다', (broken) => {
    const { s } = setup();
    play(s, ['failed']);
    raw((d) => d.prepare('UPDATE run_results SET steps_json = ?, diagnostics_json = ?, heals_json = ?').run(broken, broken, broken));
    expect(store.dashboard()).toMatchObject({ pendingHeals: [], failures: [{ caseCode: 'TC-01', change: 'new_failure' }], overview: { passed: 0, total: 1 } });
    raw((d) => d.prepare('UPDATE pending_heals SET steps_json = ?, base_steps_json = ?').run(broken, broken));
    raw((d) => d.prepare('UPDATE cached_steps SET steps_json = ?').run(broken));
    expect(store.dashboard()).toMatchObject({ pendingHeals: [], sites: [{ reviews: 0 }] });
  });
});

it('사이트가 늘어도 쿼리 수가 같다', () => {
  const count = () => { const spy = vi.spyOn(Database.prototype, 'prepare'); store.dashboard(); const n = spy.mock.calls.length; spy.mockRestore(); return n; };
  play(site('a'), ['failed', 'passed']);
  const one = count();
  expect(one).toBeGreaterThan(0);
  for (let i = 0; i < 12; i++) play(site(`s${i}`), ['failed', 'passed']);
  expect(count()).toBe(one);
});

it('리포트 필터: 취소·실행 중은 실패가 아니고, 복구를 시도했거나 검토가 남은 결과를 묶는다', () => {
  const row = { status: 'passed' as const, executionMode: 'cached' as const, llmCalls: 0, healPending: false };
  const of = (r: object, change?: 'now_passing' | 'new_failure') => (['failed', 'healed', 'now_passing'] as ResultFilter[]).filter((f) => matchesFilter(f, { ...row, ...r }, change));
  expect(matchesFilter('all', row, undefined)).toBe(true);
  for (const status of ['failed', 'blocked', 'error', 'timeout', 'max_steps']) expect(of({ status }, 'new_failure')).toEqual(['failed']);
  for (const status of ['passed', 'cancelled', 'running']) expect(of({ status })).toEqual([]);
  expect(of({ executionMode: 'self-healed', llmCalls: 1 }, 'now_passing')).toEqual(['healed', 'now_passing']);
  expect(of({ llmCalls: 1, status: 'failed' })).toEqual(['failed', 'healed']);
  expect([of({ executionMode: 'ai', llmCalls: 3 }), of({ healPending: true })]).toEqual([[], ['healed']]);
});
