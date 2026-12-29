import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { startFixture } from '../../../fixtures/server.mjs';
import { runCase, specHash, type CaseCache, type CaseRunResult } from '../src/index.js';
import { at, banned, passWith, replay, text, web } from './cache-helpers.js';
import { dir, FakeLlm, refOf, run, site } from './helpers.js';

const testCase = { code: 'TC-01', title: '상품 상세 이동', steps: '', expected: '', path: '/products' };
const openProduct = () => new FakeLlm((s, t) => (t === 1 ? ['click', { intent: '첫 상품 클릭', ref: refOf(s, 'link "상품 1"') }] : passWith(text('상품 상세'), { type: 'url', value: '/product/1' })));
let product: CaseRunResult;
beforeAll(async () => { product = await run(openProduct(), '', { testCase }); });

describe('AI 실행을 스텝으로 컴파일하고 재실행한다', () => {
  it('1회차 통과에서 일회성 ref 없이 CachedStep을 만든다', () => {
    expect(product).toMatchObject({ status: 'passed', executionMode: 'ai' });
    expect(product.cache).toEqual({
      version: 1, specHash: specHash(testCase),
      steps: [
        { action: 'goto', intent: '시작 페이지 진입', relativePath: '/products' },
        { action: 'click', intent: '첫 상품 클릭', locator: { by: 'role', value: 'link', name: '상품 1' } },
        { action: 'assert_text_visible', intent: "'상품 상세' 문구 표시 확인", value: '상품 상세' },
        { action: 'assert_url', intent: '주소 /product/1 확인', relativePath: '/product/1' },
      ],
    });
  });

  it('2회차는 LLM 호출 0회로 통과하고, 연결이 없어도 실행된다', async () => {
    const llm = banned();
    const steps: number[] = [];
    const r = await run(llm, '', { testCase, cache: product.cache!, onStep: (s) => steps.push(s.index) });
    expect(r).toMatchObject({ status: 'passed', executionMode: 'cached', usage: { llmCalls: 0, inputTokens: 0, outputTokens: 0 } });
    expect(llm.calls).toBe(0);
    expect(steps).toEqual([1, 2, 3, 4]);
    expect(r.steps.every((s) => s.screenshot && s.source === 'cache' && s.status === 'ok')).toBe(true);
    const alone = await runCase({ testCase, cache: product.cache!, baseUrl: site.url, artifactsDir: join(dir, 'alone') });
    expect(alone.status).toBe('passed');
    await expect(runCase({ testCase, baseUrl: site.url, artifactsDir: join(dir, 'none') })).rejects.toThrow(/AI 연결/);
  });

  it('주소가 다른 서버(Local→Prod)에서도 같은 캐시로 통과한다', async () => {
    const prod = await startFixture();
    try {
      const r = await run(banned(), '', { testCase, cache: product.cache!, baseUrl: prod.url, env: 'prod' });
      expect(r.status).toBe('passed');
      expect(r.steps.every((s) => s.url.startsWith(prod.url))).toBe(true);
      expect(prod.requests).toContain('GET /product/1');
    } finally { await prod.close(); }
  });

  it('하위 경로에 올린 사이트와 루트 사이트가 캐시를 공유한다', async () => {
    web.html = (p) => (p.startsWith('/next') ? '<h1>다음 화면</h1>' : '<a href="next?tab=2#part">이동</a>');
    const r = await at(new FakeLlm((s, t) => (t === 1 ? ['click', { ref: refOf(s, 'link "이동"') }] : passWith({ type: 'url', value: '/app/next?tab=2#part' }))), { baseUrl: `${web.base}/app/`, testCase: { ...testCase, path: '' } });
    expect(r.cache!.steps.at(-1)).toMatchObject({ action: 'assert_url', relativePath: '/next?tab=2#part' });
    web.hits.length = 0;
    expect((await replay(r, { testCase: { ...testCase, path: '' } })).status).toBe('passed');
    expect(web.hits.filter((h) => !h.includes('favicon'))).toEqual(['/', '/next?tab=2']);
  });

  it('문구가 바뀌면 캐시를 쓰지 않고 AI로 실행한다', async () => {
    const edited = { ...testCase, title: '상품 상세로 이동한다' };
    const llm = openProduct();
    const r = await run(llm, '', { testCase: edited, cache: product.cache! });
    expect(r).toMatchObject({ status: 'passed', executionMode: 'ai' });
    expect(llm.seen).toHaveLength(2);
    expect(r.cache!.specHash).not.toBe(product.cache!.specHash);
    for (const bad of [{ ...product.cache!, version: 99 }, { ...product.cache!, steps: [{ action: 'rm' }] }, '{깨진'] as unknown as CaseCache[]) {
      expect((await run(openProduct(), '', { testCase, cache: bad })).executionMode).toBe('ai');
    }
  });

  it('강제 AI 실행은 통과할 때만 새 캐시를 낸다', async () => {
    const ok = await run(openProduct(), '', { testCase, cache: product.cache!, forceAi: true });
    expect(ok).toMatchObject({ executionMode: 'ai', status: 'passed', cache: { specHash: product.cache!.specHash } });
    const fail = await run(new FakeLlm(() => ['finish', { verdict: 'fail', summary: '다름' }]), '', { testCase, cache: product.cache!, forceAi: true });
    expect(fail).toMatchObject({ executionMode: 'ai', status: 'failed' });
    expect(fail.cache).toBeUndefined();
  });

  it('저장된 로그인 세션과 모든 조작을 재현한다', async () => {
    const state = join(dir, 'auth.json');
    writeFileSync(state, JSON.stringify({ cookies: [{ name: 'auth', value: '1', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] }));
    const my = { ...testCase, path: '/' };
    const r = await run(new FakeLlm((_s, t) => (t === 1 ? ['navigate', { path: '/mypage' }] : passWith(text('내 정보')))), '', { testCase: my, storageStatePath: state });
    expect((await run(banned(), '', { testCase: my, cache: r.cache!, storageStatePath: state })).status).toBe('passed');
    expect(await run(banned(), '', { testCase: my, cache: r.cache! })).toMatchObject({ status: 'failed', failedStep: 3 });

    web.html = () => `<label>이름 <input id="n"></label><select aria-label="종류"><option>가</option><option value="b">나</option></select><button onclick="if(confirm('지울까요'))log('삭제')">삭제</button>
      <div id="log"></div><p id="boot"></p><script>const log=(t)=>{const p=document.createElement('p');p.textContent=t;document.getElementById('log').append(p)};
      n.onkeydown=(e)=>{if(e.key==='Enter')log('엔터 '+n.value)};document.querySelector('select').onchange=(e)=>log('선택 '+e.target.value);
      boot.textContent='방문 '+(sessionStorage.v=Number(sessionStorage.v||0)+1);</script>`;
    const all = await at(new FakeLlm((s, t) => (t === 1 ? [
      ['set_dialog_policy', { accept: true }], ['fill', { ref: refOf(s, 'textbox "이름"'), value: '홍길동', submit: true }], ['select_option', { ref: refOf(s, 'combobox "종류"'), value: '나' }],
      ['click', { ref: refOf(s, 'button "삭제"') }], ['wait', { seconds: 0.1 }], ['scroll', { direction: 'down' }],
      ['assert_text_visible', { intent: '새로고침 전 확인', text: '엔터 홍길동' }], ['assert_text_visible', { text: '선택 b' }], ['assert_text_visible', { text: '삭제' }],
      ['reload', {}], ['assert_text_hidden', { text: '엔터 홍길동' }], ['navigate', { path: '/other' }], ['go_back', {}], ['press_key', { key: 'Tab' }],
    ] : passWith(text('방문 4')))));
    expect(all.steps.filter((s) => s.status === 'error')).toEqual([]);
    expect(all.cache!.steps.map((s) => s.action)).toEqual([
      'goto', 'set_dialog', 'fill', 'press', 'select', 'click', 'wait', 'scroll', 'assert_text_visible', 'assert_text_visible', 'assert_text_visible', 'assert_text_visible',
      'reload', 'assert_text_hidden', 'goto', 'go_back', 'press', 'assert_text_visible',
    ]);
    const again = await replay(all);
    expect(again.summary).toContain('저장된 스텝 18개');
    expect(again.status).toBe('passed');
  });
});
