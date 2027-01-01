import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listen } from '../../../fixtures/listen.mjs';
import { createProvider, disposeLocalCli, LocalCliProvider, type LlmProvider } from '../src/index.js';
import { at, banned, listPage, replay, store, text, web } from './cache-helpers.js';
import { FakeLlm, refOf, run, type Move } from './helpers.js';

type Check = { type: string; value: string };
const done = (assertions: Check[], first_screen_only?: boolean): Move =>
  ['finish', { verdict: 'pass', summary: '확인함', assertions, ...(first_screen_only === undefined ? {} : { first_screen_only }) }];
const look = (...a: Check[]) => new FakeLlm(() => done(a, true));
const ALWAYS = '첫 화면부터 이미 참인 검증뿐입니다.';
const actions = (r: { cache?: { steps: { action: string }[] } }) => r.cache?.steps.map((s) => s.action);

describe('첫 화면만 확인하는 케이스', () => {
  it('캐시해서 LLM 없이 재실행하고, 문구가 사라지면 스텝 번호와 원인을 남기고 실패한다', async () => {
    web.html = () => '<h1>오늘의 상품</h1>';
    const made = await at(look(text('오늘의 상품'), text('없는 문구')));
    expect(made).toMatchObject({ status: 'passed', executionMode: 'ai', usage: { llmCalls: 1 } });
    expect(made.cacheSkipReason).toBeUndefined();
    expect(actions(made)).toEqual(['goto', 'assert_text_visible']); // 거짓인 근거는 남지 않는다
    const again = await replay(made);
    expect(again).toMatchObject({ status: 'passed', executionMode: 'cached', usage: { llmCalls: 0 } });
    expect(again.summary).toContain('조작 없이 첫 화면만 확인했습니다.');
    web.html = () => '<h1>점검 중</h1>';
    const llm = banned();
    const gone = await at(llm, { cache: made.cache! });
    expect(gone).toMatchObject({ status: 'failed', executionMode: 'cached', failedStep: 2 });
    expect(gone.summary).toMatch(/2번 스텝.*"오늘의 상품"/);
    expect(llm.calls).toBe(0);
  });
  it('요소 근거, 스크롤과 기다리기만 한 실행, 중간에 확인한 근거도 받는다', async () => {
    web.html = () => '<h1>제목</h1><script>setTimeout(()=>{document.body.insertAdjacentHTML("beforeend","<p>늦은 안내</p>")},1200)</script>';
    const element = await at(new FakeLlm((s) => done([{ type: 'element_visible', value: refOf(s, 'heading "제목"') }], true)));
    expect(actions(element)).toEqual(['goto', 'assert_visible']);
    expect((await replay(element)).status).toBe('passed');
    const passive = await at(new FakeLlm((_s, t) => (t === 1 ? [['scroll', { direction: 'down' }], ['wait', { seconds: 1.5 }], ['assert_text_visible', { text: '늦은 안내' }]] : done([], true))));
    expect(actions(passive)).toEqual(['goto', 'scroll', 'wait', 'assert_text_visible']);
    expect((await replay(passive)).status).toBe('passed');
  });
  it('5xx와 미처리 예외는 기존과 같이 실패다', async () => {
    web.html = () => '<h1>제목</h1>';
    const made = await at(look(text('제목')));
    for (const bug of ["fetch('/boom')", "setTimeout(()=>{throw new TypeError('고장')})"]) {
      web.html = () => `<h1>제목</h1><script>${bug}</script>`;
      const ai = await at(look(text('제목')));
      const cached = await replay(made);
      expect([ai.status, cached.status]).toEqual(['failed', 'failed']);
      expect(ai.cache).toBeUndefined();
      expect(cached.summary).toContain('확정 에러 1건');
      expect((await replay(made, { failOnHardErrors: false })).status).toBe('passed');
    }
  });
  it('조작이 필요한 케이스를 남은 데이터만 보고 통과 처리하면 캐시하지 않는다', async () => {
    web.html = () => listPage;
    Object.assign(store, { items: ['커피 4,500원'], add: 'ok', delay: 0 });
    for (const declared of [undefined, false]) {
      const r = await at(new FakeLlm(() => done([text('커피 4,500원')], declared)));
      expect(r).toMatchObject({ status: 'passed', cacheSkipReason: expect.stringContaining('첫 화면만 확인하는 케이스라고 밝히지 않았습니다') });
      expect(r.cache).toBeUndefined();
    }
  });
  it('선언했어도 조작이 있었으면 기존 규칙을 쓴다', async () => {
    web.html = () => '<h1>제목</h1><button onclick="r.textContent=\'열림\'">열기</button><p id="r"></p>';
    const click = (ref: (s: string) => string, ...a: Check[]) => at(new FakeLlm((s, t) => (t === 1 ? ['click', { ref: ref(s) }] : done(a, true))));
    const open = (s: string) => refOf(s, 'button "열기"');
    const refused = await click(open, text('제목'));
    expect(refused.cache).toBeUndefined();
    expect(refused.cacheSkipReason).toBe(`${ALWAYS} AI가 첫 화면만 확인하는 케이스라고 했지만 조작이 있어 인정하지 않았습니다.`);
    // 실패한 조작도 조작이다.
    expect((await click(() => 'e99999', text('제목'))).cacheSkipReason).toContain('조작이 있어');
    // 조작의 결과가 근거면 선언과 상관없이 캐시한다. 재실행의 "검증 불가" 차단도 그대로다.
    const acted = await click(open, text('열림'));
    expect(actions(acted)).toEqual(['goto', 'click', 'assert_text_visible']);
    web.html = () => '<button>열기</button><p>열림</p>';
    expect(await replay(acted)).toMatchObject({ status: 'blocked', failedStep: 2 });
  });
  it('참인 근거가 없거나 시작 주소뿐이면 캐시하지 않는다', async () => {
    web.html = () => '<h1>제목</h1>';
    for (const a of [[], [text('없는 문구')], [{ type: 'text_hidden', value: '없는 문구' }]]) expect((await at(look(...a))).cacheSkipReason).toBe('코드로 확인한 검증이 없습니다.');
    expect((await at(look({ type: 'url', value: '/' }))).cacheSkipReason).toBe('시작 주소를 열면 늘 참인 주소 검증뿐입니다.');
    // 다른 주소로 넘어간 것은 근거가 된다.
    web.html = (p) => (p === '/login' ? '<h1>로그인</h1>' : '<script>location.replace("/login")</script>');
    expect(actions(await at(look({ type: 'url', value: '/login' })))).toEqual(['goto', 'assert_url']);
  });
});

describe('연결 방식', () => {
  const testCase = { code: 'TC-01', title: '메인 화면에 상품 제목이 보인다', steps: '', expected: '', path: '/products' };
  const check = async (llm: LlmProvider) => {
    const made = await run(llm, '', { testCase });
    expect(made).toMatchObject({ status: 'passed', executionMode: 'ai' });
    expect(actions(made)).toEqual(['goto', 'assert_visible']);
    expect(await run(banned(), '', { testCase, cache: made.cache! })).toMatchObject({ status: 'passed', executionMode: 'cached', usage: { llmCalls: 0 } });
  };
  it('로컬 CLI로 만든 캐시도 LLM 없이 재실행된다', async () => {
    await check(new LocalCliProvider({ preset: 'custom', path: process.execPath, customArgs: [resolve(import.meta.dirname, '../../../fixtures/mock-cli.mjs'), 'qa'] }));
    await disposeLocalCli();
  });

  const usage = { input_tokens: 1, output_tokens: 1 };
  type Args = Record<string, unknown>;
  const wire: ['anthropic' | 'gemini' | 'openai', (a: Args) => unknown][] = [
    ['anthropic', (input) => ({ id: 'x', type: 'message', role: 'assistant', model: 'm', stop_reason: 'tool_use', usage, content: [{ type: 'tool_use', id: 'c', name: 'finish', input }] })],
    ['gemini', (args) => ({ status: 'requires_action', steps: [{ type: 'function_call', id: 'c', name: 'finish', arguments: args }] })],
    ['openai', (args) => ({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'finish', arguments: JSON.stringify(args) } }] } }] })],
  ];
  it.each(wire)('%s API 형식', async (provider, reply) => {
    let sent = '';
    const api = createServer(async (req, res) => {
      for await (const c of req) sent += c;
      const ref = /heading \\"상품\\"[^\n]*?\[ref=(e\d+)\]/.exec(sent)?.[1] ?? 'e0';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply({ verdict: 'pass', summary: '보임', assertions: [{ type: 'element_visible', value: ref }], first_screen_only: true })));
    });
    await listen(api);
    try {
      await check(createProvider({ provider, model: 'm', apiKey: 'test-key-123456789', openaiApi: 'chat', baseUrl: `http://127.0.0.1:${(api.address() as AddressInfo).port}` }));
      expect(sent).toContain('"first_screen_only":{"type":"boolean"');
    } finally {
      api.closeAllConnections();
      api.close();
    }
  });
});
