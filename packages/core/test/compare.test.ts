import { describe, expect, it } from 'vitest';
import { compareResults, diffErrors, errorKey, initialStep, isApiSurge, matchStep, mostNotable, normalizeMessage, normalizePath, statusChange, type CaseStatus, type Comparable, type Diagnostic, type StepActionType, type StepRecord } from '../src/index.js';

const FAILING: CaseStatus[] = ['failed', 'error', 'blocked', 'timeout', 'max_steps'];
const http = (url: string, status = 500, method = 'GET', firstParty = true): Diagnostic => ({ kind: 'http', stepIndex: 1, message: `[${status}] ${method} ${url}`, url, method, status, firstParty });
const log = (message: string, kind: 'console' | 'pageerror' = 'console'): Diagnostic => ({ kind, stepIndex: 1, message, firstParty: true });
const step = (index: number, type: StepActionType, title: string, status: 'ok' | 'error' = 'ok'): StepRecord => ({ index, title, action: { type }, status, url: 'http://x/', durationMs: 1, source: 'cache' });
const steps = (n: number) => Array.from({ length: n }, (_, i) => step(i + 1, 'click', `${i + 1}번`));
const result = (o: Partial<Comparable> = {}): Comparable => ({ status: 'passed', steps: steps(3), diagnostics: [], durationMs: 1500, apiCount: 3, executionMode: 'cached', llmCalls: 0, specHash: 'a', baseUrl: 'http://x/', ...o });

describe('상태 변화', () => {
  it.each(FAILING)('통과와 %s 사이의 모든 방향', (bad) => {
    expect(statusChange(bad, 'passed')).toBe('new_failure');
    expect(statusChange('passed', bad)).toBe('now_passing');
    for (const other of FAILING) expect(statusChange(bad, other)).toBe('still_failing');
  });
  it('통과를 유지하면 표시하지 않는다', () => expect(statusChange('passed', 'passed')).toBeNull());
  it.each(['cancelled', 'running'] as const)('이번 결과가 %s이면 기준과 상관없이 표시하지 않는다', (s) => {
    for (const base of ['passed', 'failed', 'none', null] as const) expect(statusChange(s, base)).toBeNull();
  });
  it.each(['passed', ...FAILING])('%s: 기록 없음은 신규, 대상 없음과 취소·실행 중인 기준은 비교 대상 없음', (s) => {
    expect(statusChange(s as CaseStatus, null)).toBe('first');
    for (const base of ['none', 'cancelled', 'running'] as const) expect(statusChange(s as CaseStatus, base)).toBe('no_target');
  });
  it('여러 뷰포트 중 신규 실패를 먼저 고른다', () => {
    expect(mostNotable([{ change: 'still_failing' }, { change: null }, { change: 'new_failure' }] as const)?.change).toBe('new_failure');
    expect(mostNotable([{ change: null }, { change: 'now_passing' }] as const)?.change).toBe('now_passing');
    expect(mostNotable([])).toBeUndefined();
  });
});

describe('오류 정규화', () => {
  it.each([
    ['/api/orders/123', '/api/orders/98765'],
    ['/api/users/550e8400-e29b-41d4-a716-446655440000/posts', '/api/users/123e4567-e89b-12d3-a456-426614174000/posts'],
    ['/files/9f86d081884c7d65', '/files/60303ae22b998861'],
    ['/docs/507f1f77bcf86cd799439011', '/docs/507f191e810c19729de860ea'],
    ['/s/01ARZ3NDEKTSV4RRFFQ69G5FAV', '/s/01BX5ZZKBKACTAV9WEVGEMMVRZ'],
    ['/assets/index-BxYz12Ab.js', '/assets/index-DkqLmNop.js'],
    ['/static/main.a1b2c3d4.css', '/static/main.99887766.css'],
    ['/report/2026-12-30/order-15', '/report/2027-01-02/order-7'],
    ['/a/%EC%83%81%ED%92%88-1', '/a/상품-22'],
  ])('실행마다 바뀌는 경로는 같다: %s', (a, b) => expect(normalizePath(a)).toBe(normalizePath(b)));
  it.each([
    ['/api/orders', '/api/users'], ['/api/v1/orders', '/api/v2/orders'], ['/apis/v1beta1', '/apis/v1beta2'],
    ['/api/orders/1', '/api/orders'], ['/js/checkout-settings.js', '/js/checkout-payments.js'],
  ])('의미가 다른 경로는 다르다: %s, %s', (a, b) => expect(normalizePath(a)).not.toBe(normalizePath(b)));

  it.each([
    ['주문 1532 저장 실패', '주문 1533 저장 실패'],
    ['at app.js:10:25', 'at app.js:311:4'],
    ['[12:30:01] 연결 끊김', '[09:05:59] 연결 끊김'],
    ['만료: 2026-12-30T01:02:03.456Z', '만료: 2027-01-02T11:22:33Z'],
    ['만료: Wed Dec 30 2026 01:02:03 GMT+0900 (KST)', '만료: Sat Jan 2 2027 11:22:33 GMT+0900 (KST)'],
    ['GET http://127.0.0.1:3000/api/a?t=1 실패', 'GET http://127.0.0.1:3000/api/a?t=abc&u=2 실패'],
    ['/api/a?t=xx 실패', '/api/a?t=yy 실패'],
    ['응답 시간 13ms', '응답 시간 1.25ms'],
    ['세션 550e8400-e29b-41d4-a716-446655440000 없음', '세션 123e4567-e89b-12d3-a456-426614174000 없음'],
  ])('실행마다 바뀌는 문구는 같다: %s', (a, b) => expect(normalizeMessage(a)).toBe(normalizeMessage(b)));
  it.each([
    ['Request failed with status code 404', 'Request failed with status code 500'],
    ['저장 실패 응답 404', '저장 실패 응답 500'], ['HTTP 404', 'HTTP 500'], ['{"status":404}', '{"status":500}'],
    ['GET /a 404 (Not Found)', 'GET /a 500 (Internal Server Error)'],
    ["Cannot read properties of undefined (reading 'a')", "Cannot read properties of undefined (reading 'b')"],
  ])('뜻이 다른 문구는 다르다: %s', (a, b) => expect(normalizeMessage(a)).not.toBe(normalizeMessage(b)));

  it('종류, 메서드, 상태 코드, 경로로 구분한다', () => {
    const base = errorKey(http('http://x/api/a?p=1'));
    expect(errorKey(http('http://x/api/a?p=2&q=3#h'))).toBe(base);
    expect(errorKey(http('http://x:81/api/a')), '환경 주소의 포트가 바뀌어도 등록 사이트의 경로로 본다').toBe(base);
    for (const other of [http('http://x/api/a', 404), http('http://x/api/a', 502), http('http://x/api/a', 500, 'POST'), http('http://x/api/b'), http('http://x/api/a', 500, 'GET', false), { ...http('http://x/api/a'), kind: 'network' as const }]) expect(errorKey(other)).not.toBe(base);
    expect(errorKey(http('http://cdn-a.com/a', 404, 'GET', false))).not.toBe(errorKey(http('http://cdn-b.com/a', 404, 'GET', false)));
    expect(errorKey(log('같은 문구'))).not.toBe(errorKey(log('같은 문구', 'pageerror')));
    expect(errorKey({ kind: 'http', stepIndex: 1, message: '주소 없음', firstParty: true })).toContain('주소 없음');
  });
  it('새 오류, 기존 오류, 사라진 오류를 종류로 세고 지연은 뺀다', () => {
    const slow: Diagnostic = { ...http('http://x/slow'), kind: 'slow' };
    const network = (path: string): Diagnostic => ({ kind: 'network', stepIndex: 1, message: '[요청 실패]', url: `http://x${path}`, method: 'GET', firstParty: true });
    const before = [http('http://x/api/a/1', 404), log('사라질 오류'), network('/n')];
    const now = [http('http://x/api/a/2', 404), slow, http('http://x/api/a/2', 500), http('http://x/api/a/3', 500), log('새 콘솔 오류'), network('/m')];
    expect(diffErrors(now, before)).toEqual({ fresh: [2, 3, 4, 5], freshKinds: 3, keptKinds: 1, goneKinds: 2 });
    expect(diffErrors([], [slow])).toEqual({ fresh: [], freshKinds: 0, keptKinds: 0, goneKinds: 0 });
  });
});

describe('API 급증', () => {
  it.each([[3, 12, true], [3, 6, true], [3, 5, false], [2, 4, false], [2, 5, true], [1, 3, false], [1, 4, true], [10, 19, false], [10, 20, true], [0, 2, false], [0, 3, true], [5, 5, false], [12, 3, false]])('%d회 → %d회: %s', (a, b, expected) => expect(isApiSurge(a, b)).toBe(expected));
  it('기록이 없거나, 실행 방식이 다르거나, 기준이 도중에 끝났으면 경고하지 않는다', () => {
    const now = result({ apiCount: 12 });
    expect(compareResults(now, result()).api).toEqual({ baseline: 3, current: 12, surge: true });
    expect(compareResults(now, result({ apiCount: 0 })).api).toEqual({ baseline: 0, current: 12, surge: true });
    expect(compareResults(now, result({ apiCount: null })).api).toEqual({ baseline: null, current: 12, surge: false });
    expect(compareResults(result({ apiCount: null }), result()).api).toEqual({ baseline: 3, current: null, surge: false });
    const ai = compareResults(now, result({ executionMode: 'ai', llmCalls: 2 }));
    expect([ai.api.surge, ai.notes]).toEqual([false, ['mode']]);
    const short = compareResults(now, result({ status: 'failed', steps: steps(1) }));
    expect([short.api.surge, short.notes]).toEqual([false, ['base_short']]);
    expect(compareResults(result({ apiCount: 12, status: 'failed', steps: steps(2) }), result()).api.surge, '더 일찍 끝났는데도 늘었으면 급증이다').toBe(true);
  });
});

describe('비교할 때 주의할 점', () => {
  it.each<[string, Partial<Comparable>, Partial<Comparable>, string[]]>([
    ['같은 조건', {}, {}, []],
    ['캐시와 자가복구', { executionMode: 'self-healed', llmCalls: 1 }, {}, ['heal']],
    ['케이스 내용이 바뀜', { specHash: 'b' }, {}, ['spec']],
    ['과거 결과에 해시가 없음', {}, { specHash: null }, []],
    ['주소가 바뀜', { baseUrl: 'http://y/' }, {}, ['url']],
    ['이번 실행이 앞에서 끝남', { status: 'timeout', steps: steps(1) }, {}, ['current_short']],
    ['둘 다 통과했지만 스텝 수가 다름', { steps: steps(5) }, {}, ['steps']],
    ['진단이 한도까지 참', { diagnostics: Array(200).fill(log('a')) }, { diagnostics: Array(200).fill(log('a')) }, ['base_full', 'current_full']],
    ['한도 바로 아래', {}, { diagnostics: Array(199).fill(log('a')) }, []],
  ])('%s', (_name, now, before, expected) => expect(compareResults(result(now), result(before)).notes).toEqual(expected));
  it('진단을 읽을 수 없으면 오류를 비교하지 않는다', () => {
    expect(compareResults(result(), result({ diagnostics: null })).errors).toBeNull();
    expect(compareResults(result({ diagnostics: null }), result()).errors).toBeNull();
  });
});

describe('스텝 맞추기', () => {
  const base = [step(1, 'navigate', '시작'), step(2, 'click', '저장  클릭'), step(3, 'click', '닫기 클릭'), step(4, 'finish', '확인')];
  const find = (s: StepRecord, list = base) => { const m = matchStep(s, list); return m && [m.step.index, m.match]; };
  it('번호·동작·의도 → 옮겨진 스텝 → 번호와 동작 → 마지막 스텝 순서로 맞춘다', () => {
    expect(find(step(2, 'click', '저장 클릭'))).toEqual([2, 'same']);
    expect(find(step(2, 'click', '닫기 클릭'))).toEqual([3, 'moved']);
    expect(find(step(3, 'click', '창 닫기'))).toEqual([3, 'similar']);
    expect(find(step(3, 'fill', '이름 입력'))).toEqual([4, 'last']);
    expect(find(step(9, 'click', '없는 스텝'))).toEqual([4, 'last']);
    expect(find(step(1, 'navigate', '시작'), [])).toBeNull();
  });
  it('같은 의도가 여럿이면 가까운 번호를 고른다', () => expect(find(step(5, 'click', '다음'), [step(1, 'click', '다음'), step(4, 'click', '다음')])).toEqual([4, 'moved']));
});

describe('처음 여는 스텝', () => {
  const list = [step(1, 'navigate', 'a'), step(2, 'click', 'b', 'error'), step(3, 'click', 'c')];
  it.each<[string, Parameters<typeof initialStep>, number]>([
    ['검토를 기다리는 복구 스텝', ['passed', list, 2], 1],
    ['복구 스텝이 기록에 없으면 마지막', ['passed', list, 9], 2],
    ['통과는 도중에 오류가 있었어도 마지막', ['passed', list], 2],
    ['실패는 실패한 스텝', ['failed', list], 1],
    ['실패한 스텝이 없으면 마지막', ['timeout', [list[0]!, list[2]!]], 1],
    ['스텝이 없음', ['error', []], 0],
  ])('%s', (_name, args, expected) => expect(initialStep(...args)).toBe(expected));
});
