import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState, ComparisonView, Events, ResultDetail, ResultRow, RunProgress, RunView, SiteDetail } from '../src/shared/api';

/** 답할 때를 테스트가 정하는 요청 */
interface Call { method: string; arg: Record<string, unknown>; resolve(value: unknown): Promise<void>; reject(message: string): Promise<void> }
let calls: Call[];
let listeners: Partial<{ [K in keyof Events]: (p: Events[K]) => void }>;
let mod: typeof import('../src/renderer/src/store');
let log: ReturnType<typeof vi.spyOn>;
const settle = () => new Promise<void>((r) => { setImmediate(r); });

beforeEach(async () => {
  vi.resetModules();
  calls = [];
  listeners = {};
  const qa = new Proxy({}, {
    get: (_t, method: string) => method === 'on'
      ? (name: keyof Events, cb: never) => { listeners[name] = cb; }
      : (arg: Record<string, unknown> = {}) => new Promise((resolve, reject) => {
        calls.push({ method, arg, resolve: (v) => { resolve(v); return settle(); }, reject: (m) => { reject(new Error(m)); return settle(); } });
      }),
  });
  vi.stubGlobal('window', { qa });
  vi.stubGlobal('document', { documentElement: { dataset: {}, classList: { add() {}, remove() {} } } });
  vi.stubGlobal('getComputedStyle', () => ({ color: '' }));
  vi.stubGlobal('requestAnimationFrame', (f: () => void) => f());
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
  mod = await import('../src/renderer/src/store');
  void mod.init();
});

/** 아직 답하지 않은 가장 오래된 요청을 꺼낸다. */
function take(method: string, arg: Record<string, unknown> = {}): Call {
  const i = calls.findIndex((c) => c.method === method && Object.entries(arg).every(([k, v]) => c.arg[k] === v));
  if (i < 0) throw new Error(`${method} ${JSON.stringify(arg)} 요청이 없다. 남은 요청: ${calls.map((c) => c.method).join()}`);
  return calls.splice(i, 1)[0]!;
}
const waiting = () => calls.map((c) => c.method);
const store = () => mod.useStore.getState();
const changed = () => { listeners.changed!({}); };

const app = (sites: number[], extra: Partial<AppState> = {}) => ({ sites: sites.map((id) => ({ id })), run: null, theme: 'github-light', latestResultId: null, pendingHeals: [], ...extra }) as unknown as AppState;
const site = (id: number, name = `사이트 ${id}`) => ({ id, name, envs: [{ id: id * 10 }], lastEnvId: id * 10 }) as unknown as SiteDetail;
const row = (id: number, extra: Partial<ResultRow> = {}) => ({ id, status: 'passed', executionMode: 'cached', llmCalls: 0, healPending: false, ...extra }) as ResultRow;
const result = (id: number, runId: number, extra: Partial<ResultDetail> = {}) => ({ ...row(id), runId, summary: '', ...extra }) as unknown as ResultDetail;
const run = (id: number, siteId: number, results: ResultRow[], status: RunView['status'] = 'done') => ({ id, siteId, status, results }) as RunView;
const comparison = (selectedRunId: number | null = null) => ({ selectedRunId, runs: [], changes: {}, baseline: null }) as ComparisonView;
const progress = (runId: number, index = 1) => ({ runId, index }) as RunProgress;

const start = (state = app([1, 2])) => take('getState').resolve(state);
async function openSite(id: number) {
  void store().openSite(id);
  await take('getSite', { siteId: id }).resolve(site(id));
}
async function openResult(id: number, r: RunView) {
  void store().openResult(id);
  await take('getResult', { resultId: id }).resolve(result(id, r.id));
  void take('getRun').resolve(r);
  await take('getComparison').resolve(comparison());
}

describe('첫 화면', () => {
  it('사이트가 있으면 대시보드, 없으면 시작 화면이고 저장된 테마를 쓴다', async () => {
    await start(app([1], { theme: 'monokai' }));
    expect(store()).toMatchObject({ screen: 'dashboard', theme: 'monokai' });
    await store().go('settings');
    changed();
    await take('getState').resolve(app([]));
    expect(store().screen).toBe('settings');
  });
  it('첫 조회가 실패하면 알리고, 다음 changed에서 정상으로 시작한다', async () => {
    await take('getState').reject('DB 잠김');
    expect(store()).toMatchObject({ app: null, toast: { kind: 'err', text: '화면을 새로 고치지 못했습니다: DB 잠김' } });
    changed();
    await take('getState').resolve(app([1]));
    expect(store()).toMatchObject({ screen: 'dashboard', theme: 'github-light' });
  });
});

describe('refresh', () => {
  it('겹쳐 불러도 한 번에 하나만 읽고, 진행 중에 온 마지막 이벤트까지 반영한다', async () => {
    await start();
    changed();
    changed();
    changed();
    expect(waiting()).toEqual(['getState']);
    await take('getState').resolve(app([1]));
    expect(store().app!.sites).toHaveLength(1);
    expect(waiting()).toEqual(['getState']);
    changed(); // 두 번째로 읽는 도중에 온 이벤트
    await take('getState').resolve(app([1, 2]));
    await take('getState').resolve(app([1, 2, 3]));
    expect(store().app!.sites).toHaveLength(3);
    expect(waiting()).toEqual([]);
  });
  it('부른 쪽은 다시 읽는 것까지 기다린다', async () => {
    await start();
    let done = false;
    void store().refresh().then(() => { done = true; });
    changed();
    await take('getState').resolve(app([1]));
    expect(done).toBe(false);
    await take('getState').resolve(app([1]));
    expect(done).toBe(true);
  });
  it('늦게 온 상태가 그 뒤에 받은 진행률과 완료를 되돌리지 않는다', async () => {
    await start();
    changed();
    listeners.run!(progress(5, 2));
    await take('getState').resolve(app([1], { run: progress(5, 1) }));
    expect(store().run).toEqual(progress(5, 2));
    changed();
    listeners.run!({ finished: true, runId: 5, firstFailure: null, proposals: 0, error: null });
    await take('getState').resolve(app([1], { run: progress(5, 2) }));
    expect(store().run).toBeNull();
    changed();
    await take('getState').resolve(app([1], { run: progress(6) }));
    expect(store().run).toEqual(progress(6));
  });
  it('조회가 실패하면 마지막 화면을 두고 알리며, 다음 changed에서 회복한다', async () => {
    await start();
    await openSite(1);
    changed();
    await take('getState').reject('일시 오류');
    expect(store()).toMatchObject({ screen: 'workspace', site: { name: '사이트 1' }, toast: { kind: 'err', text: '화면을 새로 고치지 못했습니다: 일시 오류' } });
    expect(log).toHaveBeenCalledOnce();
    changed();
    await take('getState').resolve(app([1]));
    await take('getSite').resolve(site(1, '새 이름'));
    expect(store().site!.name).toBe('새 이름');
  });
  it('확인한 직후 사이트가 삭제되면 오류 없이 대시보드로 옮긴다', async () => {
    await start();
    await openSite(1);
    changed();
    await take('getState').resolve(app([1, 2]));
    await take('getSite').reject('사이트를 찾을 수 없습니다.');
    await take('getState').resolve(app([2]));
    expect(store()).toMatchObject({ screen: 'dashboard', site: null, toast: null });
    expect(store().app!.sites).toHaveLength(1);
  });
  it('사이트가 있는데 읽지 못하면 화면을 두고 알린다', async () => {
    await start();
    await openSite(1);
    changed();
    await take('getState').resolve(app([1]));
    await take('getSite').reject('디스크 오류');
    await take('getState').resolve(app([1]));
    expect(store()).toMatchObject({ screen: 'workspace', site: { id: 1 }, toast: { kind: 'err', text: '화면을 새로 고치지 못했습니다: 디스크 오류' } });
    // 원인을 다시 확인하는 조회까지 실패해도 원래 오류를 알린다.
    mod.useStore.setState({ toast: null });
    changed();
    await take('getState').resolve(app([1]));
    await take('getSite').reject('디스크 오류');
    await take('getState').reject('다른 오류');
    expect(store().toast!.text).toMatch(/디스크 오류$/);
  });
  it('이미 떠난 화면을 읽지 못한 것은 알리지 않는다', async () => {
    await start();
    await openSite(1);
    changed();
    await take('getState').resolve(app([1]));
    store().go('settings');
    await take('getSite').reject('디스크 오류');
    await take('getState').resolve(app([1]));
    expect(store()).toMatchObject({ screen: 'settings', toast: null });
  });
  it('사용자가 직접 한 동작의 오류를 덮어쓰지 않는다', async () => {
    await start();
    await store().attempt(() => Promise.reject(new Error('수락할 수 없습니다')));
    changed();
    await take('getState').reject('일시 오류');
    expect(store().toast!.text).toBe('수락할 수 없습니다');
  });
  it('실행 중에 연 리포트를 갱신하고, 결과가 사이트와 함께 삭제되었으면 그대로 둔다', async () => {
    await start();
    await openResult(11, run(1, 1, [row(11, { status: 'running' })], 'running'));
    changed();
    await take('getState').resolve(app([1]));
    await take('getResult').resolve(result(11, 1, { summary: '끝남' }));
    void take('getRun').resolve(run(1, 1, [row(11), row(12)], 'running'));
    await take('getComparison').resolve(comparison());
    expect(store()).toMatchObject({ result: { summary: '끝남' }, resultRun: { results: [{ id: 11 }, { id: 12 }] } });
    changed();
    await take('getState').resolve(app([1]));
    await take('getResult').reject('결과를 찾을 수 없습니다.');
    await take('getState').resolve(app([2]));
    expect(store()).toMatchObject({ screen: 'report', result: { summary: '끝남' }, toast: null });
  });
  it('끝난 실행의 리포트는 검토할 제안이 있을 때만 다시 읽는다', async () => {
    await start();
    await openResult(11, run(1, 1, [row(11)]));
    changed();
    await take('getState').resolve(app([1]));
    expect(waiting()).toEqual([]);
    await openResult(21, run(2, 1, [row(21), row(22, { healPending: true })]));
    changed();
    await take('getState').resolve(app([1]));
    expect(waiting()).toEqual(['getResult']);
  });
});

describe('사이트 열기', () => {
  it('A 다음에 B를 열면 A의 응답이 늦게 와도 B가 남는다', async () => {
    await start();
    void store().openSite(1);
    void store().openSite(2);
    await take('getSite', { siteId: 2 }).resolve(site(2));
    await take('getSite', { siteId: 1 }).resolve(site(1));
    expect(store()).toMatchObject({ screen: 'workspace', site: { id: 2 }, envId: 20 });
  });
  it('A의 늦은 실패는 알리지 않고, 마지막에 연 것의 실패는 알린다', async () => {
    await start();
    void store().openSite(1);
    void store().openSite(2);
    await take('getSite', { siteId: 1 }).reject('A 오류');
    expect(store().toast).toBeNull();
    await take('getSite', { siteId: 2 }).reject('B 오류');
    expect(store()).toMatchObject({ screen: 'dashboard', toast: { kind: 'err', text: 'B 오류' } });
  });
  it('여는 동안 다른 화면으로 옮기면 돌아오지 않는다', async () => {
    await start();
    void store().openSite(1);
    store().go('settings');
    await take('getSite').resolve(site(1));
    expect(store()).toMatchObject({ screen: 'settings', site: null });
  });
  it('이전 사이트를 새로 고치던 응답은 새로 연 사이트를 덮어쓰지 않는다', async () => {
    await start();
    await openSite(1);
    changed();
    await take('getState').resolve(app([1, 2]));
    await openSite(2);
    await take('getSite', { siteId: 1 }).resolve(site(1));
    expect(store().site!.id).toBe(2);
  });
  it('같은 사이트를 다시 열었으면 먼저 시작한 새로 고침의 응답을 버린다', async () => {
    await start();
    await openSite(1);
    changed();
    await take('getState').resolve(app([1]));
    const slow = take('getSite');
    void store().openSite(1);
    await take('getSite').resolve(site(1, '새 이름'));
    await slow.resolve(site(1, '옛 이름'));
    expect(store().site!.name).toBe('새 이름');
  });
  it('막 만든 사이트를 열 때, 만들기 전에 읽기 시작한 상태가 와도 사이트를 닫지 않는다', async () => {
    await start(app([1]));
    changed();
    await openSite(2);
    await take('getState').resolve(app([1]));
    expect(store()).toMatchObject({ screen: 'workspace', site: { id: 2 } });
  });
  it('여는 동안 데이터가 바뀌었으면 연 뒤에 다시 읽는다', async () => {
    await start();
    void store().openSite(1);
    changed();
    await take('getState').resolve(app([1]));
    await take('getSite').resolve(site(1, '바뀌기 전'));
    await take('getState').resolve(app([1]));
    await take('getSite').resolve(site(1, '바뀐 뒤'));
    expect(store().site!.name).toBe('바뀐 뒤');
    expect(waiting()).toEqual([]);
  });
});

describe('리포트 열기', () => {
  it('결과의 실행을 안 뒤에 실행과 비교를 함께 읽는다', async () => {
    await start();
    void store().openResult(11);
    expect(waiting()).toEqual(['getResult']);
    await take('getResult').resolve(result(11, 1));
    expect(waiting()).toEqual(['getRun', 'getComparison']);
  });
  it('사이트와 리포트를 겹쳐 열면 응답 순서와 관계없이 나중에 고른 것이 남는다', async () => {
    await start();
    void store().openSite(1);
    await openResult(11, run(1, 2, [row(11)]));
    await take('getSite').resolve(site(1));
    expect(store()).toMatchObject({ screen: 'report', site: null });
    void store().openResult(12);
    await openSite(2);
    await take('getResult').reject('늦은 오류');
    expect(store()).toMatchObject({ screen: 'workspace', site: { id: 2 }, result: { id: 11 }, toast: null });
  });
  it('비교를 읽지 못해도 리포트를 열고 알린다. 이미 떠났으면 알리지 않는다', async () => {
    await start();
    const open = async (leave: boolean) => {
      void store().openResult(11);
      await take('getResult').resolve(result(11, 1));
      if (leave) store().go('dashboard');
      void take('getRun').resolve(run(1, 1, [row(11)]));
      await take('getComparison').reject('비교 오류');
    };
    await open(true);
    expect(store()).toMatchObject({ screen: 'dashboard', result: null, toast: null });
    await open(false);
    expect(store()).toMatchObject({ screen: 'report', result: { id: 11 }, comparison: null, toast: { text: '비교 오류' } });
  });
  it('고른 기준은 같은 실행에서만 유지한다', async () => {
    await start();
    await openResult(11, run(3, 1, [row(11), row(12)]));
    void store().setBaseline(2);
    await take('getComparison', { baselineRunId: 2 }).resolve(comparison(2));
    expect(store().comparison!.selectedRunId).toBe(2);
    void store().openResult(12, 'case');
    await take('getResult').resolve(result(12, 3));
    take('getRun');
    expect(take('getComparison').arg).toEqual({ resultId: 12, baselineRunId: 2 });
    void store().openResult(41);
    await take('getResult').resolve(result(41, 4));
    expect(take('getComparison').arg).toEqual({ resultId: 41, baselineRunId: null });
  });
  it('앱이 대신 여는 케이스는 사용자가 고른 이동을 취소하지 않는다', async () => {
    await start();
    await openResult(11, run(1, 1, [row(11), row(12)]));
    void store().openSite(2);
    void store().openResult(12, 'filter');
    await take('getSite').resolve(site(2));
    await take('getResult').resolve(result(12, 1));
    expect(waiting()).toEqual([]);
    expect(store()).toMatchObject({ screen: 'workspace', site: { id: 2 }, result: { id: 11 } });
  });
  it('보던 리포트를 새로 고치던 응답은 새로 연 리포트를 덮어쓰지 않는다', async () => {
    await start();
    await openResult(11, run(1, 1, [row(11, { status: 'running' })], 'running'));
    changed();
    await take('getState').resolve(app([1]));
    const slow = take('getResult');
    await openResult(21, run(2, 1, [row(21)]));
    await slow.resolve(result(11, 1));
    void take('getRun').resolve(run(1, 1, [row(11)]));
    await take('getComparison').resolve(comparison());
    expect(store()).toMatchObject({ result: { id: 21 }, resultRun: { id: 2 } });
  });
  it('기준을 고른 뒤 다른 케이스로 옮기면 늦게 온 비교와 그 실패를 버린다', async () => {
    await start();
    await openResult(11, run(3, 1, [row(11), row(12)]));
    for (const answer of [(c: Call) => c.resolve(comparison(2)), (c: Call) => c.reject('늦은 오류')]) {
      void store().setBaseline(2);
      const late = take('getComparison');
      await openResult(12, run(3, 1, [row(11), row(12)]));
      await answer(late);
      expect(store()).toMatchObject({ result: { id: 12 }, comparison: { selectedRunId: null }, toast: null });
    }
  });
  it('여는 동안 실행이 끝나면 연 뒤에 다시 읽어 실행 중으로 남지 않는다', async () => {
    await start();
    void store().openResult(11);
    await take('getResult').resolve(result(11, 1, { status: 'running' }));
    changed();
    await take('getState').resolve(app([1]));
    void take('getRun').resolve(run(1, 1, [row(11, { status: 'running' })], 'running'));
    await take('getComparison').resolve(comparison());
    await take('getState').resolve(app([1]));
    await take('getResult').resolve(result(11, 1));
    void take('getRun').resolve(run(1, 1, [row(11)]));
    await take('getComparison').resolve(comparison());
    expect(store()).toMatchObject({ result: { status: 'passed' }, resultRun: { status: 'done' } });
  });
});

describe('실행 기록 목록을 다시 읽는 때', () => {
  it('실행이 시작되거나 끝나고 복구 제안이 처리될 때만 바뀐다', async () => {
    await start(app([1], { latestResultId: 11, pendingHeals: [{ resultId: 11 }] as AppState['pendingHeals'] }));
    const key = () => mod.runListKey(store());
    const first = key();
    await openResult(11, run(1, 1, [row(11), row(12)]));
    await openResult(12, run(1, 1, [row(11), row(12)]));
    changed();
    await take('getState').resolve(app([1], { latestResultId: 11, pendingHeals: [{ resultId: 11 }] as AppState['pendingHeals'] }));
    expect(key()).toBe(first);
    listeners.run!(progress(2, 1));
    const running = key();
    expect(running).not.toBe(first);
    listeners.run!(progress(2, 2));
    expect(key()).toBe(running);
    // 최근 결과의 id가 그대로여도 끝난 것을 안다.
    listeners.run!({ finished: true, runId: 2, firstFailure: null, proposals: 0, error: null });
    expect(key()).not.toBe(running);
    const before = key();
    void store().refresh();
    await take('getState').resolve(app([1], { latestResultId: 11 }));
    expect(key()).not.toBe(before);
  });
});

describe('예상 오류로 추가', () => {
  it('보고 있는 결과에 등록하고, 등록 표시만 새로 읽는다', async () => {
    await start();
    await openResult(7, run(3, 1, [row(7)]));
    void store().expectError(2);
    await take('addExpectedError', { resultId: 7, index: 2 }).resolve({ code: 'TC-01', rule: 'HTTP 403 /api/admin' });
    expect(store().toast).toEqual(expect.objectContaining({ kind: 'ok', text: expect.stringContaining('TC-01에 예상 오류 HTTP 403 /api/admin') }));
    await take('getResult', { resultId: 7 }).resolve(result(7, 3, { registered: [2] }));
    expect(store().result!.registered).toEqual([2]);
  });
  it('거절되면 이유를 알리고 화면은 그대로 둔다', async () => {
    await start();
    await openResult(7, run(3, 1, [row(7)]));
    const before = store().result;
    void store().expectError(0);
    await take('addExpectedError').reject('이미 등록한 예상 오류입니다.');
    expect(store()).toMatchObject({ result: before, toast: { kind: 'err', text: '이미 등록한 예상 오류입니다.' } });
  });
  it('응답을 기다리는 동안 다른 결과를 열었으면 덮지 않는다', async () => {
    await start();
    await openResult(7, run(3, 1, [row(7)]));
    void store().expectError(0);
    await take('addExpectedError').resolve({ code: 'TC-01', rule: 'x' });
    const late = take('getResult', { resultId: 7 });
    await openResult(8, run(4, 1, [row(8)]));
    await late.resolve(result(7, 3));
    expect(store().result!.id).toBe(8);
  });
});

describe('스캔 진행 상태', () => {
  const input = { url: 'http://a.test/', include: [], exclude: [] };
  it('요청하자마자 있고, 끝나거나 실패하면 지운다', async () => {
    for (const end of [(c: Call) => c.resolve({ siteId: 1, draftError: null }), (c: Call) => c.reject('취소')]) {
      const scan = mod.scanSite(input).catch(() => {});
      expect(store().scan).toMatchObject({ stage: 'crawl', detail: input.url });
      listeners.scan!({ stage: 'done', percent: 100, message: '', detail: '', target: { envName: null, session: { key: 'none', name: '비로그인', memo: '' }, headerNames: [] } });
      await end(take('scan'));
      await scan;
      expect(store().scan).toBeNull();
    }
  });
  it('응답보다 늦게 도착한 진행 이벤트가 끝난 스캔을 되살리지 않는다', async () => {
    const target = { envName: null, session: { key: 'none' as const, name: '비로그인', memo: '' }, headerNames: [] };
    const scan = mod.scanSite(input);
    listeners.scan!({ stage: 'draft', percent: 68, message: '초안', detail: '', target });
    expect(store().scan).toMatchObject({ stage: 'draft' });
    await take('scan').resolve({ siteId: 1, draftError: null });
    await scan;
    listeners.scan!({ stage: 'done', percent: 100, message: '', detail: '', target });
    expect(store().scan).toBeNull();
  });
  it('이미 스캔하는 중에 거부된 요청은 진행 중인 상태를 지우지 않는다', async () => {
    const first = mod.scanSite(input);
    const second = mod.scanSite({ ...input, url: 'http://b.test/' }).catch(() => {});
    await take('scan', { url: 'http://b.test/' }).reject('이미 스캔이 진행 중입니다.');
    await second;
    expect(store().scan).toMatchObject({ detail: input.url });
    await take('scan').resolve({ siteId: 1, draftError: null });
    await first;
    expect(store().scan).toBeNull();
  });
});

describe('엣지케이스 공격이 끝나면', () => {
  const attack = { ...progress(5), chaos: { mode: 'api_error', statusCode: 500, target: 'all_api' } } as RunProgress;
  const end = (extra: object = {}) => listeners.run!({ finished: true, runId: 5, ...extra } as never);
  it('모두 통과했어도 첫 결과의 진단을 연다', async () => {
    await start();
    listeners.run!(attack);
    end();
    await take('getRun', { runId: 5 }).resolve(run(5, 1, [row(50), row(51)]));
    expect(take('getResult').arg).toEqual({ resultId: 50 });
  });
  it('실패가 있으면 그 결과를 열고, 일반 실행이 모두 통과했으면 열지 않는다', async () => {
    await start();
    listeners.run!(attack);
    end({ firstFailure: 51 });
    expect(take('getResult').arg).toEqual({ resultId: 51 });
    listeners.run!({ ...progress(6), chaos: null } as RunProgress);
    end({ runId: 6 });
    await settle();
    expect(waiting()).not.toContain('getRun');
  });
});
