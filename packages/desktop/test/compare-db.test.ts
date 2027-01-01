import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CaseRunResult, CaseStatus, Diagnostic, ExecutionMode, StepRecord, ViewportKind } from '@qa-pilot/core';
import { Store } from '../src/main/db';

const fixtures = join(import.meta.dirname, '../../../fixtures');
let dir: string;
let file: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qa-pilot-db-'));
  file = join(dir, 'test.sqlite');
  store = new Store(file, () => null);
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
const GUEST = { key: 'none', name: '비로그인', memo: '' };
const raw = <T>(f: (db: Database.Database) => T): T => { const db = new Database(file); try { return f(db); } finally { db.close(); } };

const steps = (n: number): StepRecord[] => Array.from({ length: n }, (_, i) => ({ index: i + 1, title: `${i + 1}번`, action: { type: 'click' }, status: 'ok', url: 'http://a/', durationMs: 1, screenshot: `step-0${i + 1}.jpg`, source: 'cache' }));
const missing: Diagnostic = { kind: 'http', stepIndex: 2, message: '[404] GET /api/a', url: 'http://a/api/a', method: 'GET', status: 404, firstParty: true };
const outcome = (status: CaseStatus, extra: Partial<CaseRunResult> = {}): CaseRunResult => ({ status, summary: status, steps: steps(3), diagnostics: [], durationMs: 1500, usage: { inputTokens: 0, outputTokens: 0, llmCalls: 0 }, apiCount: 3, executionMode: 'cached', ...extra });

function site(name = 'a') {
  const id = store.createSite(name, [{ name: 'Local', url: `http://${name}/`, production: false }, { name: 'Prod', url: `http://${name}.com/`, production: true }]);
  store.addCase(id, null, '첫 케이스');
  store.addCase(id, null, '둘째 케이스');
  return { id, cases: store.casesForRun(id, null) };
}
type Item = [caseIndex: number, status: CaseStatus | 'running', viewport?: ViewportKind, extra?: Partial<CaseRunResult>];
/** 한 번의 실행을 저장하고 실행 id와 결과 id들을 돌려준다. */
function play(s: ReturnType<typeof site>, items: Item[], { env = 'Local', session = GUEST, status = 'done' as 'done' | 'cancelled' | null, mode = 'cached' as ExecutionMode } = {}) {
  const row = store.getSite(s.id).envs.find((e) => e.name === env)!;
  const runId = store.createRun(store.getEnv(row.id), false, 'm');
  const ids = items.map(([i, st, viewport = 'pc', extra]) => {
    const resultId = store.startResult(runId, s.cases[i]!, viewport, mode, session);
    if (st !== 'running') store.recordResult({ runId, resultId, caseId: s.cases[i]!.id, viewport, base: null, model: null, result: outcome(st, extra) });
    return resultId;
  });
  if (status) store.finishRun(runId, status);
  return { runId, ids };
}
const auto = (id: number) => store.getComparison(id, null);

describe('자동 기준', () => {
  it('취소·실행 중 기록을 건너뛰고 직전 완료 결과와 비교한다', () => {
    const s = site();
    const first = play(s, [[0, 'passed']]);
    play(s, [[0, 'cancelled']], { status: 'cancelled' });
    play(s, [[0, 'running']], { status: null });
    const now = play(s, [[0, 'failed']]);
    const c = auto(now.ids[0]!);
    expect(c.baseline).toMatchObject({ resultId: first.ids[0], runId: first.runId, status: 'passed' });
    expect(c.changes).toEqual({ [now.ids[0]!]: 'new_failure' });
  });
  it('중단된 실행이라도 그 안에서 완료한 결과는 쓴다', () => {
    const s = site();
    const stopped = play(s, [[0, 'failed'], [1, 'cancelled']], { status: 'cancelled' });
    const now = play(s, [[0, 'passed'], [1, 'passed']]);
    expect(auto(now.ids[0]!)).toMatchObject({ baseline: { resultId: stopped.ids[0], runId: stopped.runId, runCancelled: true }, runs: [] });
    expect(auto(now.ids[0]!).changes).toEqual({ [now.ids[0]!]: 'now_passing', [now.ids[1]!]: 'first' });
  });
  it('완료된 실행의 결과가 기준이면 중단된 실행이라고 하지 않는다', () => {
    const s = site();
    const done = play(s, [[0, 'passed']]);
    const now = play(s, [[0, 'failed']]);
    expect(auto(now.ids[0]!).baseline?.runCancelled).toBe(false);
    expect(store.getComparison(now.ids[0]!, done.runId).baseline?.runCancelled).toBe(false);
  });
  it('실행 중인 실행에서 끝난 결과는 기준으로 쓰지 않는다', () => {
    const s = site();
    const done = play(s, [[0, 'passed']]);
    play(s, [[0, 'failed'], [1, 'running']], { status: null });
    const now = play(s, [[0, 'failed']]);
    expect(auto(now.ids[0]!)).toMatchObject({ baseline: { runId: done.runId }, changes: { [now.ids[0]!]: 'new_failure' } });
    expect(store.getSite(s.id).suites[0]!.cases[0]!.latest?.change).toMatchObject({ kind: 'new_failure', resultId: now.ids[0] });
  });
  it('사이트·환경·뷰포트가 다르면 비교하지 않는다', () => {
    const s = site();
    play(site('b'), [[0, 'passed']]);
    play(s, [[0, 'passed']], { env: 'Prod' });
    play(s, [[0, 'passed', 'mobile'], [1, 'passed']]);
    const now = play(s, [[0, 'failed']]);
    expect(auto(now.ids[0]!)).toMatchObject({ baseline: null, changes: { [now.ids[0]!]: 'first' } });
  });
  it('옛 리포트는 그보다 이전 결과하고만 비교하고, 케이스마다 기준 실행이 다를 수 있다', () => {
    const s = site();
    const one = play(s, [[0, 'passed'], [1, 'passed']]);
    const two = play(s, [[0, 'failed']]);
    const three = play(s, [[0, 'failed'], [1, 'failed']]);
    expect(auto(one.ids[0]!)).toMatchObject({ baseline: null, runs: [], changes: { [one.ids[0]!]: 'first', [one.ids[1]!]: 'first' } });
    expect(auto(two.ids[0]!).baseline?.runId).toBe(one.runId);
    expect(auto(three.ids[0]!).baseline?.runId).toBe(two.runId);
    expect(auto(three.ids[1]!).baseline?.runId).toBe(one.runId);
    expect(auto(three.ids[0]!).changes).toEqual({ [three.ids[0]!]: 'still_failing', [three.ids[1]!]: 'new_failure' });
  });
  it('통과를 유지하거나 이번 결과가 취소·실행 중이면 변화가 없다', () => {
    const s = site();
    play(s, [[0, 'passed'], [1, 'passed']]);
    const same = play(s, [[0, 'passed'], [1, 'cancelled']], { status: 'cancelled' });
    expect(auto(same.ids[0]!).changes).toEqual({});
    const live = play(s, [[0, 'running']], { status: null });
    expect(auto(live.ids[0]!)).toMatchObject({ baseline: null, changes: {} });
  });
});

describe('직접 고른 기준', () => {
  it('고른 실행과 비교하고, 그 실행에 없는 케이스는 비교 대상 없음이다', () => {
    const s = site();
    const one = play(s, [[0, 'passed']]);
    play(s, [[0, 'failed'], [1, 'passed']]);
    const now = play(s, [[0, 'failed'], [1, 'failed']]);
    const c = store.getComparison(now.ids[0]!, one.runId);
    expect(c).toMatchObject({ selectedRunId: one.runId, baseline: { runId: one.runId }, changes: { [now.ids[0]!]: 'new_failure', [now.ids[1]!]: 'no_target' } });
    expect(store.getComparison(now.ids[1]!, one.runId).baseline).toBeNull();
    expect(store.getComparison(now.ids[1]!, one.runId).runs.map((r) => [r.runId, r.passed, r.total, r.hasCase])).toEqual([[one.runId + 1, 1, 2, true], [one.runId, 1, 1, false]]);
  });
  it('다른 사이트·환경, 취소·실행 중, 자기 자신과 이후 실행은 거부하고 목록에도 없다', () => {
    const s = site();
    const good = play(s, [[0, 'passed']]);
    const refused = [
      play(site('b'), [[0, 'passed']]), play(s, [[0, 'passed']], { env: 'Prod' }), play(s, [[0, 'passed']], { status: 'cancelled' }), play(s, [[0, 'running']], { status: null }),
    ];
    const now = play(s, [[0, 'failed']]);
    refused.push(now, play(s, [[0, 'passed']]), { runId: 999, ids: [] });
    expect(auto(now.ids[0]!).runs.map((r) => r.runId)).toEqual([good.runId]);
    for (const r of refused) expect(() => store.getComparison(now.ids[0]!, r.runId)).toThrow('비교 기준으로 쓸 수 없는 실행입니다');
  });
});

describe('비교 내용', () => {
  it('API 횟수, 새 오류, 스텝 화면을 함께 돌려준다', () => {
    const s = site();
    play(s, [[0, 'passed']]);
    const now = play(s, [[0, 'failed', 'pc', { apiCount: 12, diagnostics: [missing], durationMs: 4200 }]]);
    const { baseline } = auto(now.ids[0]!);
    expect(baseline).toMatchObject({ api: { baseline: 3, current: 12, surge: true }, duration: { baseline: 1500, current: 4200 }, errors: { fresh: [0], freshKinds: 1 }, notes: [], stepCount: 3 });
    expect(baseline!.steps[1]).toEqual({ match: 'same', index: 2, title: '2번', url: 'http://a/', screenshot: 'step-02.jpg' });
  });
  it('0회와 기록 없음을 구분해 저장한다', () => {
    const s = site();
    const zero = play(s, [[0, 'passed', 'pc', { apiCount: 0 }]]);
    const { apiCount: _, ...none } = outcome('error');
    const runId = store.createRun(store.getEnv(store.getSite(s.id).envs.find((e) => e.name === 'Local')!.id), false, 'm');
    const resultId = store.startResult(runId, s.cases[0]!, 'pc', 'ai', GUEST);
    store.recordResult({ runId, resultId, caseId: s.cases[0]!.id, viewport: 'pc', base: null, model: null, result: none });
    expect([store.getResult(zero.ids[0]!).apiCount, store.getResult(resultId).apiCount]).toEqual([0, null]);
    expect(auto(resultId).baseline?.api).toEqual({ baseline: 0, current: null, surge: false });
  });
  it('삭제된 케이스·환경의 리포트도 열린다', () => {
    const s = site();
    play(s, [[0, 'passed']]);
    const now = play(s, [[0, 'failed']]);
    store.updateSite(s.id, 'a', [{ key: store.listEnvs(s.id).find((e) => e.name === 'Prod')!.env_key, name: 'Prod', url: 'http://a.com/', production: true }], () => {});
    expect(auto(now.ids[0]!).changes).toEqual({ [now.ids[0]!]: 'new_failure' });
    store.deleteCase(s.cases[0]!.id);
    expect(store.getResult(now.ids[0]!).caseId).toBeNull();
    expect(auto(now.ids[0]!)).toMatchObject({ baseline: null, changes: { [now.ids[0]!]: 'no_target' } });
    expect(store.getComparison(now.ids[0]!, 1)).toMatchObject({ baseline: null, runs: [{ hasCase: false }] });
  });
  it.each(['{깨짐', '{}', 'null', '[null]', '[{"index":1}]', '["글자"]'])('저장된 JSON이 %s여도 리포트가 열린다', (broken) => {
    const s = site();
    const before = play(s, [[0, 'passed']]);
    const now = play(s, [[0, 'failed']]);
    const spoil = (id: number) => raw((d) => d.prepare('UPDATE run_results SET steps_json = ?, diagnostics_json = ?, heals_json = ? WHERE id = ?').run(broken, broken, broken, id));
    spoil(before.ids[0]!);
    expect(store.getResult(now.ids[0]!).damaged).toBe(false);
    expect(auto(now.ids[0]!).baseline).toMatchObject({ errors: null, steps: [null, null, null], stepCount: 0 });
    spoil(now.ids[0]!);
    expect(store.getResult(now.ids[0]!)).toMatchObject({ damaged: true, steps: [], diagnostics: [], heals: [], initialStep: 0 });
    expect(auto(now.ids[0]!).changes).toEqual({ [now.ids[0]!]: 'new_failure' });
  });
});

describe('부분 손상', () => {
  const keep = steps(3);
  const write = (id: number, column: 'steps_json' | 'heals_json', value: unknown) => raw((d) => d.prepare(`UPDATE run_results SET ${column} = ? WHERE id = ?`).run(value === null ? null : JSON.stringify(value), id));
  it.each<[string, object]>([
    ['소요 시간 없음', { durationMs: undefined }], ['소요 시간이 null', { durationMs: null }], ['소요 시간이 글자', { durationMs: '10' }],
    ['주소 없음', { url: undefined }], ['주소가 숫자', { url: 1 }], ['상태 없음', { status: undefined }], ['모르는 상태', { status: 'passed' }],
  ])('%s인 스텝만 빼고 알린다', (_name, broken) => {
    const s = site();
    const { ids } = play(s, [[0, 'failed']]);
    write(ids[0]!, 'steps_json', [keep[0], { ...keep[1], ...broken }, keep[2]]);
    expect(store.getResult(ids[0]!)).toMatchObject({ damaged: true, steps: [{ index: 1 }, { index: 3 }], initialStep: 1 });
  });
  it('v0.1부터 저장해 온 형식은 손상이 아니다', () => {
    const s = site();
    const { ids } = play(s, [[0, 'failed']]);
    const { screenshot: _, ...noShot } = keep[0]!;
    write(ids[0]!, 'steps_json', [{ ...noShot, durationMs: 0, url: '', source: 'system' }, { ...keep[1], status: 'error', error: '이유', source: 'ai' }]);
    expect(store.getResult(ids[0]!)).toMatchObject({ damaged: false, steps: [{ index: 1 }, { index: 2 }] });
  });
  it('복구 기록만 깨져도 알리고, 기록이 없는 것은 손상이 아니다', () => {
    const s = site();
    const { ids } = play(s, [[0, 'failed']]);
    const heal = { stepIndex: 2, intent: 'a', beforeLocator: { by: 'text', value: 'x' }, beforeText: 'x', reason: '' };
    const read = (value: unknown) => { write(ids[0]!, 'heals_json', value); const r = store.getResult(ids[0]!); return [r.damaged, r.heals.length, r.steps.length]; };
    expect(read(null)).toEqual([false, 0, 3]);
    expect(read([heal])).toEqual([false, 1, 3]);
    expect(read([heal, { stepIndex: 3 }])).toEqual([true, 1, 3]);
    expect(read({})).toEqual([true, 0, 3]);
    raw((d) => d.prepare("UPDATE run_results SET heals_json = '{깨짐' WHERE id = ?").run(ids[0]));
    expect(store.getResult(ids[0]!)).toMatchObject({ damaged: true, heals: [], steps: [{}, {}, {}] });
  });
});

describe('워크스페이스', () => {
  const latest = (s: ReturnType<typeof site>) => store.getSite(s.id).suites.flatMap((x) => x.cases).map((c) => c.latest);
  it('최근 실행의 여러 뷰포트 중 신규 실패를 먼저 보인다', () => {
    const s = site();
    const before = play(s, [[0, 'passed', 'pc'], [0, 'failed', 'mobile'], [1, 'failed']]);
    const now = play(s, [[0, 'failed', 'pc'], [0, 'failed', 'mobile'], [1, 'passed']]);
    const [a, b] = latest(s);
    expect(a).toMatchObject({ id: now.ids[1], status: 'failed', change: { kind: 'new_failure', resultId: now.ids[0], viewport: 'pc', envName: 'Local' } });
    expect(a!.change!.baselineAt).toBe(raw((d) => d.prepare('SELECT started_at FROM run_results WHERE id = ?').pluck().get(before.ids[0])));
    expect(b).toMatchObject({ status: 'passed', change: { kind: 'now_passing' } });
  });
  it('실행 중에 먼저 끝난 케이스도 최근 결과로 보이고, 기준 시각이 리포트와 같다', () => {
    const s = site();
    const stopped = play(s, [[0, 'passed'], [1, 'cancelled']], { status: 'cancelled' });
    raw((d) => d.prepare('UPDATE run_results SET started_at = 5000 WHERE id = ?').run(stopped.ids[0]));
    const live = play(s, [[0, 'failed'], [1, 'running']], { status: null });
    const [a, b] = latest(s);
    expect(a).toMatchObject({ id: live.ids[0], status: 'failed', change: { kind: 'new_failure', baselineAt: 5000 } });
    expect(auto(live.ids[0]!).baseline).toMatchObject({ startedAt: 5000, runCancelled: true });
    expect(b).toBeNull();
  });
  it('다른 환경의 결과나 취소된 기록과 비교하지 않는다', () => {
    const s = site();
    play(s, [[0, 'failed']], { env: 'Prod' });
    play(s, [[0, 'passed']]);
    play(s, [[0, 'cancelled']], { status: 'cancelled' });
    expect(latest(s)).toMatchObject([{ status: 'passed', change: { kind: 'first', baselineAt: null } }, null]);
    play(s, [[0, 'passed']]);
    expect(latest(s)[0]!.change).toBeNull();
  });
  it('리포트의 자동 비교와 같은 결론을 낸다', () => {
    const s = site();
    const statuses: CaseStatus[] = ['passed', 'failed', 'cancelled', 'timeout', 'passed', 'passed', 'blocked'];
    for (const status of statuses) {
      const { ids } = play(s, [[0, status]]);
      if (status !== 'cancelled') expect(latest(s)[0]!.change?.kind ?? null).toBe(auto(ids[0]!).changes[ids[0]!] ?? null);
    }
  });
});

describe('마이그레이션', () => {
  const version = () => raw((d) => d.pragma('user_version', { simple: true }));
  const columns = () => raw((d) => (d.pragma('table_info(run_results)') as { name: string }[]).map((c) => c.name));
  const reopen = () => { store.close(); store = new Store(file, () => null); };

  it('v3부터 다시 여러 번 적용해도 데이터와 열이 그대로다', () => {
    const s = site();
    const { ids } = play(s, [[0, 'passed', 'pc', { apiCount: 7 }]]);
    const before = columns();
    for (let i = 0; i < 2; i++) {
      raw((d) => d.pragma('user_version = 3'));
      reopen();
      expect([version(), columns(), store.getResult(ids[0]!).apiCount]).toEqual([7, before, 7]);
    }
  });
  it.each([1, 2, 3, 4])('v%d DB를 열면 과거 결과가 남고 횟수는 기록 없음이다', (v) => {
    store.close();
    rmSync(file);
    raw((d) => {
      for (const f of ['v0.1-schema.sql', 'v0.2-a1-schema.sql', 'v0.2-a2-schema.sql', 'v0.2-a3-schema.sql'].slice(0, v)) d.exec(readFileSync(join(fixtures, f), 'utf8'));
      d.exec(`INSERT INTO sites (id, name, created_at) VALUES (1, 'a', 1); INSERT INTO test_suites VALUES (1, 1, 's', 1);
        INSERT INTO site_environments VALUES (1, 1, 'local', 'http://a/', 'a');
        INSERT INTO test_cases (id, suite_id, code, title, sort) VALUES (1, 1, 'TC-01', '첫 케이스', 1);
        INSERT INTO test_runs VALUES (1, 1, 'local', 'http://a/', 0, 'm', 'done', 1000, 2000), (2, 1, 'local', 'http://a/', 0, 'm', 'done', 3000, 4000);
        INSERT INTO run_results (id, run_id, case_id, case_code, case_title, viewport, status, started_at) VALUES (1, 1, 1, 'TC-01', 't', 'pc', 'passed', 1000), (2, 2, 1, 'TC-01', 't', 'pc', 'failed', 3000)`);
      expect(d.pragma('user_version', { simple: true })).toBe(v);
    });
    store = new Store(file, () => null);
    expect(version()).toBe(7);
    expect(store.getSite(1).suites[0]!.cases[0]).toMatchObject({ expectedErrors: [], rulesDamaged: false });
    expect(store.getResult(2)).toMatchObject({ errorVerdict: null, registered: [] });
    expect(store.getResult(2)).toMatchObject({ apiCount: null, status: 'failed', damaged: false });
    expect(auto(2)).toMatchObject({ changes: { 2: 'new_failure' }, baseline: { resultId: 1, api: { baseline: null, current: null, surge: false } } });
    expect(store.getSite(1).suites[0]!.cases[0]!.latest?.change?.kind).toBe('new_failure');
    const s = { id: 1, cases: store.casesForRun(1, null) };
    expect(auto(play(s, [[0, 'passed']]).ids[0]!).baseline?.api).toEqual({ baseline: null, current: 3, surge: false });
  });
});
