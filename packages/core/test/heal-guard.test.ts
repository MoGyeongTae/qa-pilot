import { describe, expect, it } from 'vitest';
import type { CachedStep } from '../src/index.js';
import { banned, listPage, store } from './cache-helpers.js';
import { buttons, cacheOf, click, healRun, pick, role, see } from './heal-helpers.js';

const cache = cacheOf(click('저장'), see('저장 완료'));
/** AI를 부르지 않고 실패해야 한다. */
const untouched = async (html: string, c = cache, extra: Parameters<typeof healRun>[3] = {}) => {
  const llm = banned();
  const r = await healRun(html, llm, c, extra);
  expect(llm.calls).toBe(0);
  expect(r.usage.llmCalls).toBe(0);
  expect(r.heals).toBeUndefined();
  expect(r.proposedCache).toBeUndefined();
  return r;
};

describe.concurrent('AI를 부르지 않는 경우', () => {
  it('꺼져 있거나 연결이 없으면 A-1과 똑같이 실패한다', async () => {
    const html = buttons(['보관하기', '저장 완료']);
    const want = '2번 스텝(저장 클릭)에서 실패했습니다: 요소를 찾지 못했습니다: button "저장"';
    for (const extra of [{ selfHealingEnabled: false }, { selfHealingEnabled: undefined }] as {}[]) expect(await untouched(html, cache, extra)).toMatchObject({ status: 'failed', executionMode: 'cached', summary: want });
    const none = await healRun(html, undefined, cache);
    expect(none).toMatchObject({ status: 'failed', summary: want, usage: { llmCalls: 0 } });
    expect(none.heals).toBeUndefined();
  });
  it('검증 스텝은 모두 복구하지 않는다', async () => {
    const html = `${buttons(['저장', '저장됨'])}<p>늘 보임</p>`;
    const steps: CachedStep[] = [see('저장 완료'), { action: 'assert_text_hidden', intent: '사라짐', value: '늘 보임' }, { action: 'assert_visible', intent: '요소', locator: role('heading', '완료') }, { action: 'assert_url', intent: '주소', relativePath: '/done' }];
    for (const r of await Promise.all(steps.map((s) => untouched(html, cacheOf(click('저장'), s))))) expect(r).toMatchObject({ status: 'failed', failedStep: 3 });
  });
  it('시작 페이지가 열리지 않으면 복구하지 않는다', async () => {
    expect(await untouched('', cache, { baseUrl: 'http://127.0.0.1:1' })).toMatchObject({ status: 'error', failedStep: 1 });
  });
  it.each([['5xx', "<script>fetch('/boom')</script>"], ['예외', '<script>setTimeout(() => { throw new Error(1) })</script>']])('이미 %s가 있으면 실패하고, 확정 에러 판정을 껐으면 복구한다', async (_n, bug) => {
    const html = bug + buttons(['보관하기', '저장 완료']);
    expect((await untouched(html)).summary).toContain('이미 5xx 응답이나 미처리 예외');
    expect(await healRun(html, pick('보관하기'), cache, { failOnHardErrors: false })).toMatchObject({ status: 'passed', executionMode: 'self-healed' });
  });
  it.each(['/api/add', '/drop'])('앞선 클릭의 API가 실패해 다음 요소가 없으면 복구하지 않는다: %s', async (path) => {
    store.add = '400';
    const r = await untouched(`<button onclick="fetch('${path}').catch(() => {})">열기</button><button>확인</button>`, cacheOf(click('열기'), click('다음'), see('끝')));
    expect(r).toMatchObject({ status: 'failed', failedStep: 3 });
    expect(r.summary).toContain('앞선 조작 뒤에 API 요청이 실패');
  });
  it('통과 근거가 이미 참이면 검증 불가로 끝낸다', async () => {
    expect(await untouched(`${buttons(['보관하기', '저장 완료'])}<p>저장 완료</p>`)).toMatchObject({ status: 'blocked', failedStep: 2 });
  });
  it('느리게 뜨는 요소는 기존 시간만큼 기다리고, API가 늦으면 조금 더 기다린다', async () => {
    expect(await untouched(`<div id="d"></div><p id="r"></p><script>setTimeout(() => { d.innerHTML = '<button onclick="r.textContent=\\'저장 완료\\'">저장</button>' }, 6000)</script>`)).toMatchObject({ status: 'passed', executionMode: 'cached' });
    Object.assign(store, { items: ['커피 4,500원'], delay: 9000 });
    const del: CachedStep = { action: 'click', intent: '삭제', locator: role('button', '삭제') };
    expect(await untouched(listPage, cacheOf(del, { action: 'assert_text_hidden', intent: '사라짐', value: '커피 4,500원' }), { timeoutMs: 60_000 }).finally(() => { store.delay = 0; })).toMatchObject({ status: 'passed', executionMode: 'cached' });
  });
  it.each([['비활성', buttons(['저장', '저장 완료', 'disabled'], ['보관하기', '저장 완료'])], ['가려짐', `${buttons(['저장', '저장 완료'])}<div style="position:fixed;inset:0"></div>`]])('%s 요소의 조작 실패는 복구하지 않는다', async (_n, html) => {
    expect(await untouched(html)).toMatchObject({ status: 'failed', failedStep: 2, executionMode: 'cached' });
  });
});
