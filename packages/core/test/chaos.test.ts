import { describe, expect, it } from 'vitest';
import { describeChaos, judgeChaos, parseChaosConfig, runCase, type ChaosConfig, type ChaosEvidence } from '../src/index.js';
import { bodyHash, causedByClicks, isGraphqlRead, isLogging } from '../src/chaosAttack.js';
import { PROBE, watchScreen } from '../src/chaosProbe.js';
import { base, goto, kinds, see, show, sites } from './chaos-helpers.js';
import { banned, passWith, text } from './cache-helpers.js';
import { FakeLlm, pass, refOf } from './helpers.js';

describe('설정', () => {
  it('기본값을 채우고 이름을 붙인다', () => {
    expect(parseChaosConfig({ mode: 'double_click' })).toEqual({ mode: 'double_click', intervalMs: 80, windowMs: 1500 });
    expect(parseChaosConfig({ mode: 'api_delay', delayMs: 3000 })).toEqual({ mode: 'api_delay', delayMs: 3000, target: 'all_api' });
    expect(([{ mode: 'double_click' }, { mode: 'api_delay', delayMs: 1500 }, { mode: 'api_delay', delayMs: 3000 }, { mode: 'api_error', statusCode: 500 }, { mode: 'api_error', statusCode: 429 }] as ChaosConfig[]).map(describeChaos)).toEqual(['더블클릭 공격', 'API 지연 1.5s', 'API 지연 3s', 'HTTP 500 주입', 'HTTP 429 주입']);
  });
  it.each([null, [], 'double_click', {}, { mode: 'x' }, { mode: 'double_click', intervalMs: 0 }, { mode: 'double_click', intervalMs: 80.5 }, { mode: 'double_click', windowMs: 60_000 }, { mode: 'double_click', delayMs: 1500 },
    { mode: 'api_delay' }, { mode: 'api_delay', delayMs: 2000 }, { mode: 'api_delay', delayMs: '3000' }, { mode: 'api_delay', delayMs: 3000, target: 'x' }, { mode: 'api_delay', delayMs: 3000, target: null }, { mode: 'api_error', statusCode: 503 }, { mode: 'api_error', statusCode: 500, url: '/' }])('정해지지 않은 값은 받지 않는다: %j', (v) => {
    expect(() => parseChaosConfig(v)).toThrow('올바르지 않습니다');
  });
  it('운영이 아니라고 밝히지 않으면 브라우저를 열기 전에 막는다', async () => {
    show('<p>글</p>');
    const chaos: ChaosConfig = { mode: 'double_click' };
    const { production: _p, ...unknown } = base();
    for (const o of [unknown, { ...unknown, production: true }, { ...unknown, production: false, env: 'prod' as const }, { ...unknown, production: 0 as unknown as boolean }]) await expect(runCase({ ...o, provider: banned(), chaos })).rejects.toThrow('운영 환경에서는');
    await expect(runCase({ ...base(), provider: banned(), chaos: null as unknown as ChaosConfig })).rejects.toThrow('올바르지 않습니다');
    expect(sites.own.seen).toEqual([]);
  });
});

describe('판정', () => {
  const e = (o: Partial<ChaosEvidence>): ChaosEvidence => ({ config: { mode: 'api_delay', delayMs: 3000, target: 'all_api' }, status: 'passed', summary: '요약', failedStep: 2, byAi: false, applied: 1, pressed: 1, skipped: 0, findings: [], ...o });
  const error = { mode: 'api_error', statusCode: 500, target: 'all_api' } as const;
  const dbl = { mode: 'double_click', intervalMs: 80, windowMs: 1500 } as const;
  it.each<[string, Partial<ChaosEvidence>, string, string]>([
    ['버팀', {}, 'resilient', 'passed'],
    ['취소', { status: 'cancelled' }, 'inconclusive', 'cancelled'],
    ['대상 없음', { applied: 0 }, 'not_applied', 'blocked'],
    ['시작 전 실패', { applied: 0, status: 'failed' }, 'unrelated', 'blocked'],
    ['시작 전 오류', { applied: 0, status: 'error' }, 'unrelated', 'error'],
    ['지연 중 스텝 실패', { status: 'failed' }, 'defect', 'failed'],
    ['지연 중 시간 초과', { status: 'timeout' }, 'defect', 'failed'],
    ['AI가 낸 실패는 그대로 쓰지 않음', { status: 'failed', byAi: true }, 'inconclusive', 'blocked'],
    ['AI 시간 초과', { status: 'timeout', byAi: true }, 'inconclusive', 'timeout'],
    ['오류 주입 뒤 스텝 실패', { config: error, status: 'failed' }, 'resilient', 'passed'],
    ['오류 주입 뒤 AI 검증 불가', { config: error, status: 'blocked', byAi: true }, 'resilient', 'passed'],
    ['AI가 통과시켜도 결함은 실패', { config: error, byAi: true, findings: [{ kind: 'pageerror', stepIndex: 1, message: 'x' }] }, 'defect', 'failed'],
    ['오류 주입 중 AI 연결 실패', { config: error, status: 'error', byAi: true }, 'inconclusive', 'error'],
    ['더블클릭 뒤 스텝 실패', { config: dbl, status: 'failed' }, 'inconclusive', 'blocked'],
  ])('%s', (_n, o, verdict, status) => { expect(judgeChaos(e(o))).toMatchObject({ verdict, status }); });
});

describe('더블클릭의 요약은 두 번 누른 수와 막은 수를 나눈다', () => {
  const sum = (o: Partial<ChaosEvidence>) => judgeChaos({ config: { mode: 'double_click', intervalMs: 80, windowMs: 1500 }, status: 'passed', summary: '', failedStep: 0, byAi: false, applied: 0, pressed: 0, skipped: 0, findings: [], ...o });
  it('모두 막았으면 눌렀다고 쓰지 않는다', () => {
    expect(sum({ applied: 2 }).summary).toMatch(/^2차 클릭 2번을 화면이 모두 막았고 중복/);
    expect(sum({ applied: 3, pressed: 2 }).summary).toMatch(/^클릭 2번을 연달아 눌렀고 1번은 화면이 2차 클릭을 막았지만 중복/);
    expect(sum({ applied: 1, pressed: 1 }).summary).toMatch(/^클릭 1번을 연달아 눌렀지만 중복/);
    expect(sum({ applied: 1, findings: [{ kind: 'pageerror', stepIndex: 1, message: 'x' }] }).summary).toMatch(/^2차 클릭 1번을 화면이 모두 막았지만 결함이/);
  });
  it('화면만 옮기는 클릭에서 난 결함은 공격한 수가 0이어도 남긴다', () => {
    expect(sum({ skipped: 1 })).toMatchObject({ verdict: 'not_applied', status: 'blocked' });
    expect(sum({ skipped: 1, findings: [{ kind: 'pageerror', stepIndex: 1, message: 'x' }] })).toMatchObject({ verdict: 'defect', summary: expect.stringMatching(/^화면을 옮기는 클릭을 연달아 눌렀더니/) });
  });
});

it.each([
  ['POST', '/api/log', true], ['POST', '/logs/', true], ['POST', '/v1/track', true], ['POST', '/g/collect', true], ['POST', '/rum/metrics', true],
  ['POST', '/api/login', false], ['POST', '/api/blog', false], ['POST', '/events', false], ['POST', '/api/logs/1', false], ['POST', '/api/catalog', false], ['POST', '/api/log-book', false], ['DELETE', '/api/log', false], ['PUT', '/api/metrics', false],
])('로그 수집으로 보는 경로: %s %s → %s', (method, path, expected) => { expect(isLogging(method, path)).toBe(expected); });

describe('중복 요청을 가르는 규칙', () => {
  const t = { first: 1000, second: 1080 };
  const at = (start: number, end?: number, failed?: boolean) => ({ start, ...(end === undefined ? {} : { end }), ...(failed === undefined ? {} : { failed }) });
  it.each<[string, ReturnType<typeof at>[], boolean]>([
    ['클릭마다 하나', [at(1005), at(1086)], true],
    ['한 번의 클릭이 둘', [at(1005), at(1006)], false],
    ['앞의 요청이 끝난 직후', [at(1005, 1700, false), at(1705)], true],
    ['1초 간격 폴링', [at(1005, 1020, false), at(2005)], false],
    ['실패 뒤 300ms 재시도', [at(1005, 1010, true), at(1310)], false],
    ['첫 클릭 전에 나간 것', [at(900), at(1090)], false],
    ['하나뿐', [at(1005)], false],
  ])('%s', (_n, sent, expected) => { expect(causedByClicks(sent, t)).toBe(expected); });
  it('multipart는 구분 문자열을 빼고 비교한다', () => {
    const b = (x: string, v = '1') => bodyHash(Buffer.from(`--${x}\r\nname="a"\r\n\r\n${v}\r\n--${x}--`), `multipart/form-data; boundary=${x}`);
    expect(b('AAA')).toBe(b('BBB'));
    expect(b('AAA')).not.toBe(b('AAA', '2'));
  });
  it('GraphQL 조회와 변경을 구분한다', () => {
    const q = (v: unknown, path = '/graphql') => isGraphqlRead(path, JSON.stringify(v));
    expect([q({ query: '{ a }' }), q({ query: '# 주석\nquery A { a }' }), q([{ query: 'query { a }' }]), q({ operationName: 'A', extensions: { persistedQuery: {} } })]).toEqual([true, true, true, true]);
    expect([q({ query: 'mutation { a }' }), q({ query: 'fragment F on A { a } mutation { b }' }), q([{ query: '{ a }' }, { query: 'mutation { a }' }]), q({ query: '커피' }, '/api'), q({ operationName: 'A' }, '/api'), isGraphqlRead('/graphql', 'x')]).toEqual([false, false, false, false, false, false]);
  });
});

it('켜졌다 꺼지는 로딩은 고착으로 보지 않는다', async () => {
  let n = 0;
  const s = { blank: false, crash: false, notice: false, frozen: false };
  const r = await watchScreen({ state: async () => ({ ...s, loading: Math.floor(n++ / 2) % 2 === 0 }), loading: true, pending: () => false, lastAt: () => 0, delayMs: 0, sleep: (ms) => new Promise((f) => { setTimeout(f, ms); }) });
  expect(r.problem).toBeNull();
  expect(r.waitedMs).toBeLessThan(PROBE.busy * 2 + 1000);
});

describe('AI 실행', () => {
  it('공격 종류를 알려 주고, AI의 판정 대신 검사 결과로 정하며, 캐시를 만들지 않는다', async () => {
    show(`<h1>목록</h1><p id="out"></p><script>fetch('/api/items').then((r) => { if (!r.ok) throw new Error('깨짐'); });</script>`);
    const ai = new FakeLlm(() => passWith(text('목록')));
    const r = await runCase({ ...base(), provider: ai, chaos: { mode: 'api_error', statusCode: 429 } });
    expect(r).toMatchObject({ status: 'failed', aiVerdict: 'pass' });
    expect(kinds(r)).toEqual(['pageerror']);
    expect(ai.seen[0]).toContain('엣지케이스 공격 중 (HTTP 429 주입)');
    for (const k of ['cache', 'cacheSkipReason', 'proposedCache', 'heals']) expect(r).not.toHaveProperty(k);
  });
  it('오류를 주입한 뒤 동작이 실패하면 더 묻지 않고 검사로 넘어간다', async () => {
    show(`<h1>목록</h1><button disabled>다음</button><p role="alert"></p><script>fetch('/api/items').then(() => { document.querySelector('[role=alert]').textContent = '오류가 났습니다'; });</script>`);
    const ai = new FakeLlm((s) => ['click', { ref: refOf(s, '다음') }]);
    const r = await runCase({ ...base(), provider: ai, chaos: { mode: 'api_error', statusCode: 500 } });
    expect(r, r.summary).toMatchObject({ status: 'passed', usage: { llmCalls: 1 }, chaos: { verdict: 'resilient' } });
  });
  it('더블클릭은 AI의 클릭에도 적용한다', async () => {
    show(`<button id="b">등록</button><script>b.onclick = () => fetch('/api/add', { method: 'POST', body: '1' });</script>`);
    const r = await runCase({ ...base(), provider: new FakeLlm((s, n) => (n === 1 ? ['click', { ref: refOf(s, '등록') }] : pass)), chaos: { mode: 'double_click' } });
    expect(kinds(r)).toEqual(['duplicate_mutation']);
  });
  it('캐시 실행은 자가복구를 켜 두어도 AI를 부르지 않는다', async () => {
    show('<p>글</p>');
    const { strike, click } = await import('./chaos-helpers.js');
    const ai = banned();
    const r = await strike({ mode: 'double_click' }, [click('없음'), see('글')], { provider: ai, selfHealingEnabled: true });
    expect(r).toMatchObject({ status: 'blocked', usage: { llmCalls: 0 } });
    expect(ai.calls).toBe(0);
    void goto;
  });
});
