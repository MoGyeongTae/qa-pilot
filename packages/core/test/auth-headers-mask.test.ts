import { afterAll, describe, expect, it } from 'vitest';
import { canExpect, checkAuthHeader, headerSecrets, isTooShortToMask, openLoginSession, ruleFromDiagnostic, specHash, type CachedStep, type LlmProvider, type RunCaseOptions } from '../src/index.js';
import { HeaderGate, isHeaderTarget, replaceCut, replaceSecrets } from '../src/authHeaders.js';
import { storeProblem } from '../src/compiler.js';
import { html, recorder, type Handler, type Recorder } from './auth-headers-helpers.js';
import { passWith, text } from './cache-helpers.js';
import { cacheOf, click, pick, role, see, testCase } from './heal-helpers.js';
import { FakeLlm, refOf, run } from './helpers.js';

const open: Recorder[] = [];
// 동시에 도는 테스트가 있어, 하나가 끝날 때 닫으면 다른 테스트의 서버까지 닫힌다.
afterAll(async () => { await Promise.all(open.splice(0).map((s) => s.close())); });
const serve = async (h: Handler) => { const s = await recorder(h); open.push(s); return s; };

describe('이름과 값의 검사', () => {
  it('쓸 수 있는 헤더는 앞뒤 공백만 정리한다', () => {
    expect(checkAuthHeader(' Authorization ', ' Bearer abc.def ')).toEqual({ name: 'Authorization', value: 'Bearer abc.def' });
    for (const n of ['X-API-Key', 'x-vercel-protection-bypass', 'CF-Access-Client-Secret', 'Ocp-Apim-Subscription-Key', 'X-Amz-Security-Token', 'X-Goog-IAM-Authorization-Assertion', 'a'.repeat(3), 'X-Auth-Token-V2', 'secure-token', 'originator']) expect(checkAuthHeader(n, 'v')).toEqual({ name: n, value: 'v' });
    expect(checkAuthHeader('X-A', 'x'.repeat(4096)).value).toHaveLength(4096);
  });
  it.each(['Host', 'content-length', 'Transfer-Encoding', 'CONNECTION', 'Keep-Alive', 'Upgrade', 'TE', 'Trailer', 'Proxy-Authorization', 'Sec-Fetch-Site', 'Cookie', 'Origin', 'Referer', 'User-Agent', 'Content-Type', 'Accept-Encoding', 'Set-Cookie', 'Access-Control-Request-Method'])('예약된 이름 %s는 거부한다', (n) => {
    expect(() => checkAuthHeader(n, 'value-1')).toThrow('등록할 수 없습니다');
  });
  it.each([
    ['', 'v'], ['   ', 'v'], ['X A', 'v'], ['X:A', 'v'], ['X-가', 'v'], ['X\r\nY', 'v'], ['a'.repeat(65), 'v'], ['X-A', ''], ['X-A', '  '],
    ['X-A', 'a\r\nX-B: 1'], ['X-A', 'a\n'], ['X-A', 'a\0'], ['X-A', 'a\x07b'], ['X-A', 'a\x7f'], ['X-A', '값'], ['X-A', 'x'.repeat(4097)], ['X-A', 'a\tb'],
  ])('잘못된 이름이나 값은 거부한다: %j', (n, v) => { expect(() => checkAuthHeader(n, v)).toThrow(/[가-힣]/); });
  it('이름 칸에 토큰을 넣으면 거부하고, 어느 거부 문구에도 입력한 값이 없다', () => {
    const tokens = ['Bearer abcdef123456', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcDEF123', 'sk-live-0a1b2c3d4e5f', 'ghp_16C7e42F292c6912E7710c838347Ae178B4a', '0f8fad5bd9cb469fa16570867728950e', 'Authorization: Bearer abcdef123456', 'zK9mQ2xV7pL4'];
    for (const t of tokens) {
      let message = '';
      try { checkAuthHeader(t, 'Authorization'); } catch (e) { message = (e as Error).message; }
      expect(message).not.toBe('');
      expect(message).not.toContain(t.slice(0, 6));
    }
    for (const v of ['secret-value\r\nx', 'secret-value'.repeat(500), 'secret-value-값']) expect(() => checkAuthHeader('X-A', v)).toThrow(expect.not.objectContaining({ message: expect.stringContaining('secret-value') }));
  });
  it('주소는 스킴, 호스트, 포트가 모두 같아야 한다', () => {
    const t = { origin: 'https://App.test/base?x=1' };
    expect(['https://app.test/a', 'https://app.test:443/'].map((u) => isHeaderTarget(u, t))).toEqual([true, true]);
    expect(['http://app.test/', 'https://app.test:444/', 'https://x.app.test/', 'https://app.test.evil.test/', 'https://app.test@evil.test/', 'wss://app.test/', 'x', 'data:,'].map((u) => isHeaderTarget(u, t))).toEqual(Array(8).fill(false));
  });
});

describe('가릴 값', () => {
  const basic = `Basic ${Buffer.from('admin:p@ss word/1').toString('base64')}`;
  it('값 전체, 방식 뒤의 값, Basic을 푼 비밀번호, 따옴표 안의 값을 긴 것부터 찾는다', () => {
    expect(headerSecrets(['Bearer abcdef-123'])).toEqual(['Bearer abcdef-123', 'abcdef-123']);
    expect(headerSecrets([basic])).toEqual([basic, basic.slice(6), 'admin:p@ss word/1', 'p@ss word/1']);
    expect(headerSecrets(['Token token="abcdef-9"'])).toContain('abcdef-9');
  });
  it('주소와 JSON 안에서 바뀐 표기도 가린다', () => {
    const s = headerSecrets([basic]);
    for (const form of ['p@ss word/1', 'p%40ss%20word%2F1', 'p%40ss%20word%2f1', 'p%40ss+word%2F1', JSON.stringify(basic)]) expect(replaceSecrets(`<${form}>`, s)).toMatch(/^<"?••••••"?>$/);
    expect(replaceCut('앞 abcdef-1', headerSecrets(['Bearer abcdef-123']))).toBe('앞 ••••••');
  });
  it('정규식과 바꾸기에서 특별한 글자도 그대로 찾고, 겹친 공백은 화면처럼 하나로 줄인 것도 찾는다', () => {
    const odd = '.*+?^${}()|[]\\$&$1';
    expect(replaceSecrets(`<${odd}> .*+? $&`, [odd])).toBe('<••••••> .*+? $&');
    expect(replaceSecrets('<abc-def>', ['abc-def'], () => '$&$1')).toBe('<$&$1>');
    expect(replaceSecrets('<ab  cd ef> <ab cd ef>', ['ab  cd ef'])).toBe('<••••••> <••••••>');
  });
  it('여섯 자보다 짧은 값은 가리지 않고, 저장할 때 알릴 수 있다', () => {
    expect(headerSecrets(['12345', 'Bearer abc'])).toEqual(['Bearer abc']);
    expect(['12345', 'Bearer abc', `Basic ${Buffer.from('admin:1234').toString('base64')}`, 'abcdef', 'Bearer abcdef'].map(isTooShortToMask)).toEqual([true, true, true, false, false]);
  });
});

const TOKEN = 'tok/3f9a+7c51e2d84b06';
const PASSWORD = 'Pa55 w@rd-77';
const headers = { Authorization: `Bearer ${TOKEN}`, 'X-Basic': `Basic ${Buffer.from(`qa:${PASSWORD}`).toString('base64')}` };
const LEAKS = [TOKEN, encodeURIComponent(TOKEN), PASSWORD, encodeURIComponent(PASSWORD), headers['X-Basic'].slice(6), TOKEN.slice(0, 9), PASSWORD.slice(0, 8)];
const leaksIn = (value: unknown) => { const s = JSON.stringify(value); return LEAKS.filter((l) => s.includes(l)); };
/** 받은 값을 본문, 화면, 주소, 콘솔, 예외, 대화상자, 제목에 되돌려 보내는 사이트 */
const echo: Handler = (req, res) => {
  const token = String(req.headers.authorization ?? '').slice(7);
  const pad = (n: number) => 'x'.repeat(n);
  if (req.url!.startsWith('/api')) return void res.writeHead(500, { 'content-type': 'text/plain' }).end(`${pad(590)}${token} got ${req.headers.authorization}`);
  if (req.url!.startsWith('/js.js')) return void res.writeHead(200).end('');
  html(res, `<title>${token}</title><button onclick="go()">보내기 ${token}</button><p>토큰 ${token}</p><p id="r"></p><script>
    const t=${JSON.stringify(token)},p=${JSON.stringify(PASSWORD)};
    function go(){alert('받음 '+t+p);console.error('실패 '+t+' '+p);console.error('${pad(990)}'+t);fetch('/api/'+encodeURIComponent(t)+'?q='+encodeURIComponent(p),{method:'POST',body:JSON.stringify({v:t})});
      history.pushState(0,'','/at/'+encodeURIComponent(t));setTimeout(()=>{throw new Error('예외 '+t)});r.textContent='완료 '+p}</script>`);
};
const go = async (own: Recorder, llm: LlmProvider, o: Partial<RunCaseOptions> = {}) => run(llm, '', { baseUrl: own.url, extraHeaders: { origin: own.url, headers }, testCase, ...o });

describe('되돌아온 값', () => {
  it('AI 실행: 프롬프트, 진단, 스텝, 요약, 캐시, 규칙 후보 어디에도 없고 판정은 원래 글로 한다', async () => {
    const own = await serve(echo);
    const llm = new FakeLlm((s, t) => t === 1 ? ['click', { ref: refOf(s, 'button'), intent: '보내기' }]
      : t === 2 ? ['assert_text_visible', { text: `완료 ${/완료 (\[가려진 값 \d+\])/.exec(s)?.[1]}`, intent: '완료 확인' }]
      : t === 3 ? ['assert_url', { path: `/at/${encodeURIComponent('x')}` }]
      : ['finish', { verdict: 'pass', summary: `화면에 ${/(\[가려진 값 \d+\])/.exec(s)?.[1] ?? ''} 와 ${TOKEN} 이 보임`, assertions: [text('완료')] }]);
    const r = await go(own, llm, { expectedErrors: [{ kind: 'http', status: 500, pattern: `/api/${TOKEN}` }, { kind: 'console', pattern: `실패 ${TOKEN}`, required: true }] });
    expect(leaksIn(llm.requests)).toEqual([]);
    expect(JSON.stringify(llm.requests)).toMatch(/가려진 값 \d/);
    expect(leaksIn(r)).toEqual([]);
    expect(JSON.stringify(r)).not.toContain('가려진 값');
    expect(r.steps[2]).toMatchObject({ status: 'ok' });
    expect(r.diagnostics.map((d) => d.kind).sort()).toEqual(expect.arrayContaining(['console', 'http', 'pageerror']));
    // 규칙은 가리기 전의 글과 맞춘다.
    expect(r.diagnostics.find((d) => d.kind === 'http')!.expected).toBeTruthy();
    expect(r.diagnostics.find((d) => d.message.startsWith('실패'))!.expected).toBeTruthy();
    expect(leaksIn(r.diagnostics.filter(canExpect).map(ruleFromDiagnostic))).toEqual([]);
  });

  it('캐시 실행과 자가복구: 저장된 스텝의 실패 문구, 복구 기록, 제안에도 없다', async () => {
    const own = await serve(echo);
    const llm = pick('button "보내기', { reason: `이름이 ${TOKEN}로 바뀜` });
    const r = await go(own, llm, { cache: cacheOf({ ...click('전송'), locator: role('button', '전송') }, see('완료')), selfHealingEnabled: true });
    expect(llm.requests).toHaveLength(1);
    expect(leaksIn(llm.requests)).toEqual([]);
    expect(r.heals).toHaveLength(1);
    expect(leaksIn(r)).toEqual([]);
  });

  it('절차에 값이 적혀 있어도 AI에는 표시로 보내고, 입력할 때만 되돌린다. 페이지가 시킨 입력은 되돌리지 않는다', async () => {
    const own = await serve((req, res) => html(res, `<p>${TOKEN}</p><label>메모 <input oninput="fetch('/in',{method:'POST',body:this.value})"></label>`));
    const typed = async (steps: string) => {
      const llm = new FakeLlm((s, t) => (t === 1 ? ['fill', { ref: refOf(s, 'textbox'), value: /(\[가려진 값 \d+\])/.exec(JSON.stringify(llm.requests[0]))![1] }] : passWith(text('메모'))));
      const r = await go(own, llm, { testCase: { ...testCase, steps } });
      expect(leaksIn([llm.requests, r])).toEqual([]);
      return own.of('/in').at(-1)!.body;
    };
    expect(await typed(`메모에 ${TOKEN} 입력`)).toBe(TOKEN);
    expect(await typed('메모를 입력')).toContain(Buffer.from('[가려진 값').toString('latin1'));
  });

  it.concurrent.each(['welcome', 'welcome home', 'button', 'passed'])('흔한 낱말 %s이 값이어도 통과와 실패가 바뀌지 않는다', async (word) => {
    const own = await serve((_q, res) => html(res, '<h1>welcome</h1><button onclick="r.textContent=\'welcome home\'">open</button><p id="r"></p>'));
    const cache = cacheOf(click('open'), see('welcome home'));
    const extraHeaders = { origin: own.url, headers: { 'X-Key': word } };
    expect(await go(own, pick('x'), { cache, extraHeaders })).toMatchObject({ status: 'passed', executionMode: 'cached' });
    expect(await go(own, pick('x'), { cache: cacheOf(click('open'), see('goodbye')), extraHeaders })).toMatchObject({ status: 'failed' });
    const llm = new FakeLlm((s, t) => (t === 1 ? ['click', { ref: /\[ref=(e\d+)\]/.exec(s.split('\n').find((l) => l.includes('open'))!)![1] }] : t === 2 ? ['assert_text_visible', { text: 'welcome home' }] : passWith(text('welcome home'))));
    const r = await go(own, llm, { extraHeaders });
    expect(r, r.summary).toMatchObject({ status: 'passed' });
  });
});

const REFUSED = '비밀번호나 키처럼 저장하면 안 되는 값이 스텝에 들어 있습니다.';
const lower = (s: string) => s.replace(/%[0-9A-F]{2}/g, (x) => x.toLowerCase());
const plus = new URLSearchParams([['q', PASSWORD]]).toString();
const PATHS: [string, string][] = [
  ['URLSearchParams의 +', `/list?${plus}`], ['소문자 폼', `/list?${lower(plus)}`], ['encodeURI', `/list/${encodeURI(PASSWORD)}`],
  ['encodeURIComponent', `/list/${encodeURIComponent(PASSWORD)}`], ['소문자 %xx', `/list/${lower(encodeURIComponent(PASSWORD))}`],
];
describe('캐시에 저장하지 않는 값', () => {
  const secrets = new Set([PASSWORD, 'q"uo\\te-7']);
  const step = (s: Partial<CachedStep>): CachedStep[] => [{ action: 'click', intent: '누르기', ...s }];
  const at = role('button', '저장');
  it.each([
    ...PATHS.map(([n, relativePath]) => [n, { relativePath }]),
    ['의도', { intent: `${PASSWORD} 누르기` }], ['입력값', { value: PASSWORD }], ['대화상자', { promptText: PASSWORD }],
    ['이름', { locator: role('button', PASSWORD) }], ['문구', { locator: { ...at, hasText: PASSWORD } }],
    ['영역', { locator: { ...at, within: { selector: `[role="${PASSWORD}"]` } } }], ['영역의 문구', { locator: { ...at, within: { selector: 'li', hasText: PASSWORD } } }],
    ['iframe', { locator: { ...at, frame: ['iframe', `iframe[title="${PASSWORD}"]`] } }],
    ['따옴표가 든 iframe', { locator: { ...at, frame: [`iframe[title=${JSON.stringify('q"uo\\te-7')}]`] } }],
    ['CSS로 바꾼 id', { locator: { by: 'css', value: '#Pa55\\ w\\@rd-77' } }],
    ['나중에 늘어난 필드', { locator: { ...at, extra: { deep: [PASSWORD] } } as never }],
  ] as [string, Partial<CachedStep>][])('%s에 있으면 거부한다', (_n, s) => { expect(storeProblem(step(s), secrets)).toBe(REFUSED); });
  it('정해진 낱말인 동작과 찾는 방법은 값으로 보지 않는다', () => {
    expect(storeProblem([{ action: 'select', intent: '고르기', value: '대', locator: { by: 'placeholder', value: '크기' } }], new Set(['select', 'placeholder']))).toBeNull();
  });
  it.each(PATHS)('AI 실행: 주소에 %s 표기로 있으면 캐시를 만들지 않는다', async (_n, path) => {
    const own = await serve((req, res) => html(res, req.url === '/' ? '<h1>시작</h1>' : '<h1>목록</h1>'));
    const r = await go(own, new FakeLlm((_s, t) => (t === 1 ? ['navigate', { path, intent: '목록 열기' }] : passWith(text('목록')))));
    expect(r).toMatchObject({ status: 'passed', cacheSkipReason: REFUSED });
    expect(r.cache).toBeUndefined();
  });
  const framed: Handler = (req, res) => html(res, req.url === '/in' ? `<button onclick="top.r.textContent='끝났음'">보내기</button>` : `<iframe title="${PASSWORD}" src="/in"></iframe><p id="r"></p>`);
  it('AI 실행: iframe의 이름에 있으면 캐시를 만들지 않는다', async () => {
    const own = await serve(framed);
    const r = await go(own, new FakeLlm((s, t) => (t === 1 ? ['click', { ref: refOf(s, 'button "보내기'), intent: '누르기' }] : passWith(text('끝났음')))));
    expect(r).toMatchObject({ status: 'passed', cacheSkipReason: REFUSED });
  });
  it('자가복구: 새 요소의 iframe 이름에 있으면 쓰지 않는다', async () => {
    const own = await serve(framed);
    const r = await go(own, pick('button "보내기'), { cache: cacheOf(click('전송'), see('끝났음')), selfHealingEnabled: true });
    expect(r.status).toBe('failed');
    expect(r.heals![0]!.error).toBe(REFUSED);
    expect([r.proposedCache, leaksIn(r)]).toEqual([undefined, []]);
  });
  it('자가복구: 복구하지 않은 스텝에 있어도 변경을 제안하지 않는다', async () => {
    const own = await serve((_q, res) => html(res, '<button onclick="r.textContent=\'끝났음\'">보내기</button><p id="r"></p>'));
    const cache = cacheOf({ action: 'goto', intent: '목록 열기', relativePath: PATHS[0]![1] }, click('전송'), see('끝났음'));
    const r = await go(own, pick('button "보내기'), { cache, selfHealingEnabled: true });
    expect(r).toMatchObject({ status: 'passed', executionMode: 'self-healed', cacheSkipReason: REFUSED });
    expect(r.proposedCache).toBeUndefined();
  });
});

describe('줄이는 곳에 걸친 값', () => {
  /** max자로 줄이면 값의 앞 9자만 남는 글 */
  const across = (max: number, before = '') => `${before}${'가'.repeat(max - 9 - before.length)}${TOKEN} 끝`;
  it('자가복구 요청의 케이스, 의도, 기존 요소', async () => {
    const own = await serve((_q, res) => html(res, '<button>보내기</button>'));
    const c = { ...testCase, title: across(300), steps: across(500), expected: across(300) };
    const llm = pick('button "보내기');
    const cache = cacheOf({ ...click('전송'), intent: across(300), locator: role('button', across(500, 'button ""')) }, see('끝났음'));
    const r = await go(own, llm, { testCase: c, cache: { ...cache, specHash: specHash(c) }, selfHealingEnabled: true });
    expect(llm.requests).toHaveLength(1);
    // beforeLocator는 이미 저장되어 있던 캐시의 값 그대로다.
    expect(leaksIn([llm.requests, { ...r, heals: r.heals!.map((h) => ({ ...h, beforeLocator: null })) }])).toEqual([]);
  });
  it('AI가 적은 의도와 근거: 기록에 앞부분이 남지 않고, 값이 있던 의도는 가려서 저장하지 않고 캐시를 거부한다', async () => {
    const own = await serve((_q, res) => html(res, `<h1>목록</h1><p>${'가'.repeat(51)}${TOKEN}</p>`));
    const r = await go(own, new FakeLlm((_s, t) => (t === 1 ? ['assert_text_visible', { text: '목록', intent: across(120) }] : ['finish', { verdict: 'pass', summary: '확인함', first_screen_only: true, assertions: [text(`${'가'.repeat(51)}${TOKEN}`)] }])));
    expect(leaksIn(r)).toEqual([]);
    expect(r).toMatchObject({ status: 'passed', cacheSkipReason: REFUSED });
  });
  it.each([['짧은', `${TOKEN} 확인`], ['걸친', across(120)]])('%s 의도에만 값이 있어도 캐시를 거부한다', async (_n, intent) => {
    const own = await serve((_q, res) => html(res, '<h1>목록</h1>'));
    const r = await go(own, new FakeLlm((_s, t) => (t === 1 ? ['assert_text_visible', { text: '목록', intent }] : ['finish', { verdict: 'pass', summary: '확인함', first_screen_only: true, assertions: [] }])));
    expect(leaksIn(r)).toEqual([]);
    expect(r).toMatchObject({ status: 'passed', cacheSkipReason: REFUSED });
  });
  it('헤더가 없어도 비밀번호 칸의 값은 바뀐 표기와 앞부분까지 기록에서 가린다', async () => {
    const own = await serve((_q, res) => html(res, `<h1>목록</h1><input type="password" value="${PASSWORD}">`));
    const { url } = own;
    const r = await run(new FakeLlm((_s, t) => (t === 1 ? ['navigate', { path: `/list?${plus}`, intent: across(120).replace(TOKEN, PASSWORD) }] : ['finish', { verdict: 'fail', summary: `주소가 ?${plus} 임` }])), '', { baseUrl: url, testCase });
    expect(r.steps).toHaveLength(3);
    expect([PASSWORD.slice(0, 8), 'Pa55+w', 'Pa55%20w'].filter((l) => JSON.stringify(r).includes(l))).toEqual([]);
  });
});

it('붙일 헤더를 정하다 예외가 나면 헤더 없이 보내지 않고 요청을 실패시킨다', async () => {
  const sent: [string, unknown][] = [];
  let paused!: (e: unknown) => void;
  const cdp = { on: (_n: string, f: typeof paused) => { paused = f; }, send: async (n: string, p: unknown) => { sent.push([n, p]); } };
  await HeaderGate.open({ newBrowserCDPSession: async () => cdp } as never, { origin: 'https://app.test', headers });
  sent.length = 0;
  paused({ requestId: 'r1', networkId: 'n1', request: { url: 'https://app.test/', method: 'GET', headers: null } });
  await new Promise((r) => setTimeout(r, 20));
  expect(sent).toEqual([['Fetch.failRequest', { requestId: 'r1', errorReason: 'Failed' }]]);
});
it('로그인 창에는 헤더를 받는 자리가 없다', () => { expect(openLoginSession.toString()).not.toMatch(/extraHeaders|HeaderGate/); });
