import { describe, expect, it } from 'vitest';
import type { CachedStep, LlmProvider } from '../src/index.js';
import { signal, web } from './cache-helpers.js';
import { refOf } from './helpers.js';
import { buttons, cacheOf, click, Healer, healRun, pick, role, see } from './heal-helpers.js';

const cache = cacheOf(click('저장'), see('저장 완료'));
let seq = 0;
/** AI를 불렀지만 받아들이지 않는다. 화면의 어떤 요소도 조작하지 않아야 한다. */
const refused = async (html: string, llm: LlmProvider, c = cache, extra: Parameters<typeof healRun>[3] = {}) => {
  const id = `/api/touched-${++seq}`;
  const r = await healRun(html.replaceAll('/api/touched', id), llm, c, extra);
  expect(r).toMatchObject({ status: 'failed', failedStep: 2, executionMode: 'cached', usage: { llmCalls: 1 }, heals: [{ stepIndex: 2, beforeText: expect.any(String), error: expect.any(String) }] });
  expect(r.heals![0]!.afterLocator).toBeUndefined();
  expect(r.proposedCache).toBeUndefined();
  expect(web.hits).not.toContain(id);
  return r.heals![0]!;
};
const touch = 'onclick="fetch(\'/api/touched\')"';

describe.concurrent('AI의 답을 받아들이지 않는 경우', () => {
  const page = `<button ${touch}>보관하기</button><h1>안내</h1><input aria-label="메모">`;
  it.each<[string, Healer, RegExp]>([
    ['not_found', new Healer(() => ({ status: 'not_found', reason: '후보가 모호합니다.' })), /찾지 못했습니다/],
    ['없는 ref', new Healer(() => ({ status: 'found', ref: 'e999' })), /화면에 없는/],
    ['ref 형식', new Healer(() => ({ status: 'found', ref: 'button >> nth=0' })), /올바르게 지정/],
    ['ref 타입', new Healer(() => ({ status: 'found', ref: 12 })), /정해진 형식/],
    ['JSON 아님', new Healer(() => '보관하기 버튼입니다'), /정해진 형식/],
    ['서로 다른 답 둘', new Healer((s) => `{"status":"found","ref":"${refOf(s, '보관하기')}","reason":"a"} {"status":"not_found","ref":"","reason":"b"}`), /정해진 형식/],
    ['잘린 응답', new Healer((s) => ({ status: 'found', ref: refOf(s, '보관하기') }), 'length'), /잘렸습니다/],
    ['거절', new Healer(() => '', 'refusal'), /거절/],
    ['호출 오류', new Healer(() => { throw new Error('서버 오류 sk-abcdefgh12345'); }), /서버 오류 •+$/],
    ['누를 수 없는 요소', pick('heading "안내"'), /이 동작\(클릭\)을 할 수 없습니다/],
  ])('%s', async (_n, llm, why) => { expect((await refused(page, llm)).error).toMatch(why); });

  const fill: CachedStep = { action: 'fill', intent: '이름 입력', locator: role('textbox', '이름'), value: '홍길동' };
  it.each([
    ['비밀번호', '<label>비밀번호 <input type="password"></label>', 'textbox "비밀번호"', fill, /민감한 입력란/],
    ['토큰', '<label>API token <input></label>', 'textbox "API token"', fill, /민감한 입력란/],
    ['클릭도 비밀번호 칸이면', '<label>비밀번호 <input type="password"></label>', 'textbox "비밀번호"', click('저장'), /민감한 입력란/],
    ['입력란이 아님', `<button ${touch}>이름 바꾸기</button>`, 'button "이름 바꾸기"', fill, /입력\)을 할 수 없습니다/],
    ['드롭다운이 아님', '<label>분류 <input></label>', 'textbox "분류"', { ...fill, action: 'select' as const }, /선택\)을 할 수 없습니다/],
    ['의도에 없는 삭제', `<button ${touch}>모두 삭제</button>`, 'button "모두 삭제"', click('저장'), /결제·삭제·탈퇴·발송/],
    ['의도에 없는 결제', `<button ${touch} aria-label="바로 결제">다음</button>`, 'button "바로 결제"', click('저장'), /결제·삭제·탈퇴·발송/],
    ['이름이 SVG 제목뿐인 삭제', `<button ${touch}><svg width="20" height="20"><title>삭제</title><rect width="20" height="20"/></svg></button>`, 'button "삭제"', click('저장'), /결제·삭제·탈퇴·발송/],
    ['저장하면 안 되는 이름', `<button ${touch}>sk-abcdefgh12345</button>`, 'button "sk-', click('저장'), /저장하면 안 되는 값/],
  ] as const)('%s', async (_n, html, needle, step, why) => {
    const h = await refused(html, pick(needle), cacheOf(step, see('저장 완료')));
    expect(h.error).toMatch(why);
    expect(JSON.stringify(h)).not.toContain('sk-abcdefgh12345');
  });
  it.each([
    ['role=button', 'div role="button" tabindex="0"', 'div', fill], ['role=tab', 'div role="tab" tabindex="0"', 'div', fill], ['링크', 'a href="#"', 'a', fill], ['role=button, 클릭', 'div role="button" tabindex="0"', 'div', click('저장')],
  ] as const)('버튼·링크 안에 있는 민감한 입력란: %s', async (_n, open, close, step) => {
    const body = (field: string) => `<${open}>로그인 ${field}</${close}>`;
    const why = await Promise.all([['<input type="password" aria-label="별명">', 'textbox "별명"'], ['<input aria-label="API token">', 'textbox "API token"']].map(([f, n]) => refused(body(f!), pick(n!), cacheOf(step, see('저장 완료')))));
    for (const h of why) expect(h.error).toMatch(/민감한 입력란/);
  });
  it('"비밀번호 찾기" 버튼은 입력란이 아니므로 쓴다', async () => {
    const r = await healRun(buttons(['비밀번호 찾기', '저장 완료', 'id="find-password" aria-label="비밀번호 찾기"']), pick('비밀번호 찾기'), cache);
    expect(r).toMatchObject({ status: 'passed', executionMode: 'self-healed' });
  });
  it('답을 기다리는 사이에 기존 요소가 나타나면 바꾸지 않는다', async () => {
    const late = signal(`d.innerHTML = '<button onclick="r.textContent=\\'저장 완료\\'">저장</button>'`);
    const html = `${buttons(['보관하기', '다른 결과'])}<div id="d"></div>${late.script}`;
    const r = await healRun(html, new Healer(async (s) => { await late.fire(); return { status: 'found', ref: refOf(s, '보관하기') }; }), cache);
    expect(r).toMatchObject({ status: 'passed', executionMode: 'cached', usage: { llmCalls: 1 }, heals: [{ error: '기존 요소가 늦게 나타나 바꾸지 않았습니다.' }] });
    expect(r.proposedCache).toBeUndefined();
  });
  it('복구한 요소의 조작이 실패해도 다시 묻거나 다시 누르지 않는다', async () => {
    const html = buttons(['보관하기', '저장 완료', 'disabled']);
    const llm = pick('보관하기');
    const r = await healRun(html, llm, cache);
    expect(r).toMatchObject({ status: 'failed', failedStep: 2, heals: [{ afterText: 'button "보관하기"' }] });
    expect(llm.requests).toHaveLength(1);
    expect(r.proposedCache).toBeUndefined();
  });
});

it.concurrent('AI 응답을 기다리는 동안 취소와 제한 시간을 따른다', async () => {
  const html = buttons(['보관하기', '저장 완료']);
  const hang = () => new Healer(() => new Promise(() => {}));
  const c = new AbortController();
  const at = Date.now();
  const r = await healRun(html, hang(), cache, { signal: c.signal, onHeal: () => setTimeout(() => c.abort(), 500) });
  expect(r).toMatchObject({ status: 'cancelled', heals: [{ stepIndex: 2, error: expect.any(String) }] });
  expect(r.proposedCache).toBeUndefined();
  expect(Date.now() - at).toBeLessThan(15_000);
  expect(await healRun(html, hang(), cache, { timeoutMs: 12_000 })).toMatchObject({ status: 'timeout', failedStep: 2 });
});
