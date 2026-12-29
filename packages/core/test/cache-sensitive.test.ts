import type { Browser } from 'playwright';
import { describe, expect, it, vi } from 'vitest';
import { runCase } from '../src/index.js';
import { at, banned, passWith, text, web } from './cache-helpers.js';
import { dir, FakeLlm, refOf, type Move } from './helpers.js';

const frame = (inner: string) => `<iframe id="f" title="안쪽" srcdoc="${inner.replaceAll('"', '&quot;')}"></iframe>`;
/** '포커스' 버튼이 focus를 실행한 뒤 key를 누른다. 키가 전달되면 '눌림'이 보인다. */
const press = (key: string, body: string, focus: string) => {
  web.html = () => `<button onclick="${focus}">포커스</button>${body}<p id="r"></p><script>function hit() { r.textContent = '눌림'; } addEventListener('keydown', hit);</script>`;
  return at(new FakeLlm((s, t) => (t === 1 ? [['click', { ref: refOf(s, 'button "포커스"') }], ['press_key', { key }]] : passWith(text('눌림')))));
};
const inFrame = (field: string) => frame(`${field}<script>addEventListener('keydown', () => parent.hit())</script>`);
const innerFocus = "f.contentDocument.querySelector('input').focus()";
const refusal = expect.stringContaining('민감한 입력값');

describe('민감한 입력란의 키 입력', () => {
  it.each([
    ['Shift+A', '<input id="p" type="password">', 'p.focus()'],
    ['Digit1', '<input id="p" type="password">', 'p.focus()'],
    ['Space', '<input id="p" type="password">', 'p.focus()'],
    ['a', '<b id="k">비밀번호</b><input id="p" aria-labelledby="none k">', 'p.focus()'],
    ['a', '<label for="p">값</label><label for="p">인증번호</label><input id="p">', 'p.focus()'],
    ['KeyA', inFrame('<input type="password">'), innerFocus],
    ['a', '<x-pin id="p"></x-pin><script>const s = p.attachShadow({ mode: "closed" }); s.innerHTML = "<input type=password>"; p.go = () => s.firstChild.focus();</script>', 'p.go()'],
  ])('%s: 캐시하지 않고 값을 가린다 (%#)', async (key, body, focus) => {
    const r = await press(key, body, focus);
    expect(r).toMatchObject({ status: 'passed', cacheSkipReason: refusal });
    expect(r.cache).toBeUndefined();
    expect(r.steps.find((s) => s.action.type === 'press_key')!.action.value).not.toBe(key);
  });
  it.each([
    ['Tab', '<input id="p" type="password">', 'p.focus()'],
    ['a', '<label>메모 <input id="p"></label>', 'p.focus()'],
    ['a', inFrame('<label>메모 <input></label>'), innerFocus],
  ])('%s: 값이 드러나지 않으면 캐시한다 (%#)', async (key, body, focus) => {
    const r = await press(key, body, focus);
    expect(r.cacheSkipReason).toBeUndefined();
    expect(r.cache!.steps.map((s) => s.action)).toEqual(['goto', 'click', 'press', 'assert_text_visible']);
  });
  it('iframe 안 비밀번호 값도 AI와 결과에 넘기지 않는다', async () => {
    web.html = () => `${frame('<input type="password" value="frame-pw-77"><p>현재 값 frame-pw-77</p>')}<h1>제목</h1>`;
    const llm = new FakeLlm(() => ['finish', { verdict: 'pass', summary: 'frame-pw-77 확인' }] as Move);
    const r = await at(llm);
    expect(llm.seen[0]).toContain('현재 값');
    expect(llm.seen.join() + JSON.stringify(r)).not.toContain('frame-pw-77');
  });
});

describe('저장하지 않는 값', () => {
  it('주소의 인증 코드와 너무 긴 입력값', async () => {
    web.html = (path) => (path.startsWith('/done') ? '<h1>도착함</h1>' : '<label>메모 <input oninput="r.textContent=\'입력됨\'"></label><p id="r"></p>');
    const link = await at(new FakeLlm((_s, t) => (t === 1 ? ['navigate', { path: '/done?code=abc' }] : passWith(text('도착함')))));
    expect(link).toMatchObject({ status: 'passed', cacheSkipReason: '주소에 토큰처럼 보이는 값이 있습니다.' });
    const fill = (n: number) => at(new FakeLlm((s, t) => (t === 1 ? ['fill', { ref: refOf(s, 'textbox'), value: '가'.repeat(n) }] : passWith(text('입력됨')))));
    expect((await fill(5001)).cacheSkipReason).toBe('입력값이 너무 깁니다.');
    expect((await fill(5000)).cache).toBeDefined();
  });
});

it('취소한 뒤 늦게 만들어진 컨텍스트도 닫는다', async () => {
  const close = vi.fn(async () => {});
  const browser = { newContext: () => new Promise((r) => setTimeout(() => r({ close }), 300)) } as unknown as Browser;
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 50);
  const r = await runCase({ provider: banned(), browser, signal: abort.signal, baseUrl: web.base, artifactsDir: dir, testCase: { code: 'TC-01', title: 't', steps: '', expected: '', path: '/' } });
  expect(r.status).toBe('cancelled');
  expect(close).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
});
