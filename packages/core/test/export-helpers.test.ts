import ts from 'node:module';
import { afterAll, describe, expect, it } from 'vitest';
import { exportPlaywright, type CachedStep, type ErrorPolicy, type ExpectedErrorRule, type PlaywrightSession } from '../src/index.js';
import { workspace } from './playwright-harness.js';

/** 헬퍼는 쓰는 것만 골라 넣으므로, 고르는 조합마다 쓰지 않거나 빠진 선언이 없어야 한다. */
const ws = workspace();
afterAll(() => ws.close());

const ALL_OFF: ErrorPolicy = { failOnHardErrors: false, failOn4xx: false, failOnConsoleError: false };
const make = (steps: CachedStep[], policy: Partial<ErrorPolicy>, expectedErrors: ExpectedErrorRule[], session: PlaywrightSession | null) => {
  const { code, excluded } = exportPlaywright({ siteName: '사이트', envName: 'QA', baseUrl: 'http://127.0.0.1:1/', at: 0, fileName: 'a.spec.ts', timeoutMs: 60_000, policy, cases: [{ suite: '기본', code: 'TC-01', title: '제목', viewport: 'pc', steps, expectedErrors, session }] }, { headerValues: [], apiKeys: [] });
  expect(excluded).toEqual([]);
  return code!;
};
const session = (login: boolean, headerNames: string[]): PlaywrightSession => ({ id: 'p1', name: '관리자', login, headerNames });
const SESSIONS = { 비로그인: null, 로그인: session(true, []), 헤더: session(false, ['Authorization']), 둘다: session(true, ['Authorization', 'X-Key']) };
const HTTP: ExpectedErrorRule = { kind: 'http', status: 404 };
const TEXT: ExpectedErrorRule = { kind: 'console' };
const RULES: Record<string, ExpectedErrorRule[]> = {
  없음: [], http: [HTTP], http패턴: [{ ...HTTP, pattern: '/api', required: true }], 콘솔: [TEXT], 콘솔패턴: [{ ...TEXT, pattern: '경고' }], 예외패턴: [{ kind: 'pageerror', pattern: '실패' }], 섞음: [{ ...HTTP, pattern: '/api' }, { ...TEXT, pattern: '경고' }],
};
const POLICIES = Array.from({ length: 8 }, (_, i): ErrorPolicy => ({ failOnHardErrors: !!(i & 1), failOn4xx: !!(i & 2), failOnConsoleError: !!(i & 4) }));

const go: CachedStep = { action: 'goto', intent: '열기', relativePath: '/' };
const sees: CachedStep = { action: 'assert_text_visible', intent: '확인', value: '완료' };
const el = { by: 'role', value: 'button', name: '저장' } as const;
const second = { ...el, nth: 1, count: 2 };
/** 동작마다 하나씩. 조작이 없는 것, 순번을 검증에만 쓰는 것, 호스트부터 세는 주소처럼 헬퍼가 달라지는 것을 넣는다. */
const STEPS: Record<string, CachedStep[]> = {
  첫화면: [go, sees],
  호스트주소: [{ ...go, relativePath: '/x', relativeTo: 'host' }, sees],
  숨은문구: [go, { ...sees, action: 'assert_text_hidden' }],
  요소: [go, { action: 'assert_visible', intent: '확인', locator: el }],
  순번요소: [go, { action: 'assert_visible', intent: '확인', locator: second }],
  주소: [go, { action: 'click', intent: '누르기', locator: el }, { action: 'assert_url', intent: '확인', relativePath: '/done' }],
  호스트주소확인: [go, { action: 'click', intent: '누르기', locator: el }, { action: 'assert_url', intent: '확인', relativePath: '/done', relativeTo: 'host' }],
  ...Object.fromEntries(([['click'], ['fill', '값'], ['select', '값'], ['press', 'Enter']] as const).flatMap(([action, value]) => [['', el], ['순번', second]].map(([name, locator]) =>
    [`${action}${name as string}`, [go, { action, intent: '조작', locator, ...(value ? { value } : {}) } as CachedStep, sees]]))),
  키만: [go, { action: 'press', intent: '누르기', value: 'Enter' }, sees],
  새로고침: [go, { action: 'reload', intent: '새로고침' }, sees],
  뒤로: [go, { action: 'go_back', intent: '뒤로' }, sees],
  스크롤: [go, { action: 'scroll', intent: '내리기', value: 'down' }, sees],
  기다리기: [go, { action: 'wait', intent: '기다리기', value: '1' }, sees],
  대화상자: [go, { action: 'set_dialog', intent: '수락', value: 'accept', promptText: '이름' }, { action: 'click', intent: '누르기', locator: el }, sees],
};

it('오류 설정, 예상 오류, 세션, 동작의 조합마다 strict tsc에서 쓰지 않거나 빠진 선언이 없다', async () => {
  const files = new Map<string, string>();
  for (const [p, policy] of POLICIES.entries()) for (const [r, rules] of Object.entries(RULES)) for (const [s, who] of Object.entries(SESSIONS)) files.set(`설정${p}-${r}-${s}`, make(STEPS.click!, policy, rules, who));
  for (const [a, steps] of Object.entries(STEPS)) for (const [e, policy, rules] of [['끔', ALL_OFF, []], ['켬', {}, []], ['규칙', ALL_OFF, RULES.섞음!]] as const) for (const s of ['비로그인', '헤더'] as const) files.set(`${a}-${e}-${s}`, make(steps, policy, [...rules], SESSIONS[s]));
  for (const [name, code] of files) ws.write(`${name}.spec.ts`, code);
  expect(files.size).toBe(8 * 7 * 4 + Object.keys(STEPS).length * 6);
  const bad = (await ws.typecheck()).split('\n').filter((l) => l.includes('error'));
  expect(bad.slice(0, 5), `${bad.length}건`).toEqual([]);
}, 120_000);

describe('인증 헤더 헬퍼', () => {
  interface Cdp { on(name: string, f: (e: unknown) => unknown): void; send(method: string, x: { requestId?: string }): Promise<void>; detach(): Promise<void> }
  type Loaded = { sendHeaders(browser: { newBrowserCDPSession(): Promise<Cdp> }, names: Record<string, string>): Promise<() => Promise<void>>; hideValues(s: string): string };
  /** 만든 코드에서 헬퍼만 꺼내 실행한다. */
  const load = (env: Record<string, string>): Loaded => {
    const js = ts.stripTypeScriptTypes(make(STEPS.click!, {}, [], SESSIONS.둘다)).replace(/^import .*$/m, '');
    const test = Object.assign(() => {}, { use: () => {}, describe: Object.assign(() => {}, { configure: () => {} }), extend: () => test });
    return new Function('expect', 'base', 'process', `${js}\nreturn { sendHeaders, hideValues };`)(null, test, { env }) as Loaded;
  };
  const fake = (send: (method: string) => Promise<void>) => {
    const sent: string[] = [];
    let pause: (e: unknown) => unknown = () => {};
    const cdp: Cdp = { on: (_n, f) => { pause = f; }, send: (method, { requestId }) => { sent.push(`${method} ${requestId ?? ''}`.trim()); return send(method); }, detach: async () => {} };
    return { sent, browser: { newBrowserCDPSession: async () => cdp }, pause: (e: object) => pause({ requestId: 'r1', networkId: 'n1', ...e }) };
  };
  const request = { url: 'http://127.0.0.1:1/a', method: 'GET', headers: {} };

  it.each<[string, object, (method: string) => Promise<void>]>([
    ['붙일지 정하다 던짐', { request: { ...request, headers: null } }, async () => {}],
    ['요청 정보가 없음', {}, async () => {}],
    ['이어 보내기가 바로 던짐', { request }, (m) => { if (m === 'Fetch.continueRequest') throw new Error('바로'); return Promise.resolve(); }],
    ['이어 보내기를 거절하고 실패 처리도 거절함', { request }, async (m) => { if (m !== 'Fetch.enable') throw new Error('닫힘'); }],
  ])('%s: 헤더 없이 보내지 않고 요청을 실패시키며, 처리하지 않은 오류를 남기지 않는다', async (_name, event, send) => {
    const unhandled: unknown[] = [];
    const note = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', note);
    try {
      const { sent, browser, pause } = fake(send);
      await load({ A: 'Bearer abcdefgh' }).sendHeaders(browser, { Authorization: 'A' });
      expect(() => pause(event)).not.toThrow();
      await new Promise((r) => { setTimeout(r, 20); });
      expect(sent.at(-1)).toBe('Fetch.failRequest r1');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', note);
    }
  });
  it('한 값이 다른 값의 앞부분이어도 긴 값의 나머지가 남지 않는다', async () => {
    for (const env of [{ A: 'secret-one', B: 'secret-one-and-more' }, { A: 'secret-one-and-more', B: 'secret-one' }]) {
      const { sendHeaders, hideValues } = load(env);
      await sendHeaders(fake(async () => {}).browser, { 'X-A': 'A', 'X-B': 'B' });
      expect(hideValues('a secret-one-and-more b secret-one c')).toBe('a •••••• b •••••• c');
    }
  });
});
