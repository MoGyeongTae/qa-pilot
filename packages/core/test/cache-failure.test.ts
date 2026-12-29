import { beforeAll, describe, expect, it } from 'vitest';
import type { CaseRunResult } from '../src/index.js';
import { at, banned, listPage, passWith, replay, store, text, web } from './cache-helpers.js';
import { FakeLlm, refOf } from './helpers.js';

describe('캐시 실행의 실패와 오류 판정', () => {
  const page = (button: string, result: string) => `<button onclick="setTimeout(()=>{r.textContent='${result}'},300)">${button}</button><p id="r"></p>`;
  let made: CaseRunResult;
  beforeAll(async () => {
    web.html = () => page('저장', '저장 완료');
    made = await at(new FakeLlm((s, t) => (t === 1 ? ['click', { intent: '저장 클릭', ref: refOf(s, 'button "저장"') }] : passWith(text('저장 완료')))));
    expect(made.cache).toBeDefined();
  });

  it('늦게 나타나는 결과는 기다린다', async () => {
    web.html = () => `<script>setTimeout(()=>{document.body.innerHTML=${JSON.stringify(page('저장', '저장 완료'))}},3000)</script><body></body>`;
    expect((await replay(made)).status).toBe('passed');
  });
  it('요소가 바뀌면 스텝 번호와 원인을 남기고 실패한다', async () => {
    web.html = () => page('보관', '저장 완료');
    const llm = banned();
    const r = await at(llm, { cache: made.cache! });
    expect(r).toMatchObject({ status: 'failed', executionMode: 'cached', failedStep: 2 });
    expect(r.summary).toMatch(/2번 스텝\(저장 클릭\).*찾지 못했습니다: button "저장"/);
    expect(r.steps.map((s) => s.status)).toEqual(['ok', 'error']);
    expect(llm.calls).toBe(0);
  });
  it('검증이 거짓이면 실패한다', async () => {
    web.html = () => page('저장', '저장 실패');
    const r = await replay(made);
    expect(r).toMatchObject({ status: 'failed', failedStep: 3, usage: { llmCalls: 0 } });
    expect(r.summary).toContain('"저장 완료"');
  });
  it('같은 요소가 늘어나 모호해지면 고르지 않고 실패한다', async () => {
    web.html = () => page('저장', '저장 완료') + '<button onclick="r.textContent=\'다른 버튼\'">저장</button>';
    const r = await replay(made);
    expect(r).toMatchObject({ status: 'failed', failedStep: 2 });
    expect(r.summary).toMatch(/특정할 수 없습니다.*지금 2개/);
  });
  it('5xx와 미처리 예외를 AI 실행과 같은 기준으로 판정하고 설정을 따른다', async () => {
    for (const bug of ["fetch('/boom')", 'setTimeout(()=>{throw new TypeError("고장")})']) {
      web.html = () => `<button onclick="${bug.replaceAll('"', "'")};r.textContent='저장 완료'">저장</button><p id="r"></p>`;
      const ai = await at(new FakeLlm((s, t) => (t === 1 ? ['click', { ref: refOf(s, 'button "저장"') }] : passWith(text('저장 완료')))));
      const cached = await replay(made);
      expect([ai.status, cached.status]).toEqual(['failed', 'failed']);
      expect(ai.cache).toBeUndefined();
      expect(cached.summary).toContain('확정 에러 1건');
      expect(cached.diagnostics.map((d) => [d.kind, d.stepIndex, d.status])).toEqual(ai.diagnostics.map((d) => [d.kind, d.stepIndex, d.status]));
      expect((await replay(made, { failOnHardErrors: false })).status).toBe('passed');
    }
  });
  it('취소와 제한 시간을 따른다', async () => {
    web.html = () => '<p>빈 화면</p>';
    const c = new AbortController();
    setTimeout(() => c.abort(), 1500);
    const t = Date.now();
    expect((await replay(made, { signal: c.signal })).status).toBe('cancelled');
    expect(Date.now() - t).toBeLessThan(5000);
    expect(await replay(made, { timeoutMs: 3000 })).toMatchObject({ status: 'timeout', failedStep: 2 });
  });
});

describe('이전 실행의 데이터가 남은 화면', () => {
  const reason = '첫 조작 전부터 통과 근거가 이미 모두 충족되어 있어 기능 동작 여부를 판별할 수 없습니다. 이전 실행 데이터가 남아 있는지 확인해 주세요.';
  const set = (items: string[], add: typeof store.add = 'ok', delay = 0) => { web.html = () => listPage; Object.assign(store, { items, add, delay }); };
  const click = (name: string, ...a: Parameters<typeof passWith>) => new FakeLlm((s, t) => (t === 1 ? ['click', { ref: refOf(s, `button "${name}"`) }] : passWith(...a)));
  const added = () => { set([]); return at(click('추가', text('커피 4,500원'))); };

  it.each([['noop', 0], ['400', 0], ['noop', 300], ['noop', 2800]] as const)('추가가 고장(%s)났고 목록이 %dms 늦어도 통과시키지 않는다', async (broken, delay) => {
    const made = await added();
    set(['커피 4,500원'], broken, delay);
    web.hits.length = 0;
    const llm = banned();
    const r = await at(llm, { cache: made.cache! });
    expect(r).toMatchObject({ status: 'blocked', failedStep: 2, summary: reason, executionMode: 'cached', usage: { llmCalls: 0 } });
    expect(web.hits).not.toContain('/api/add');
    expect(r.steps.map((s) => s.status)).toEqual(['ok', 'error']);
    expect(llm.calls).toBe(0);
  });
  it('일부만 이미 참이면 정상 진행하고, 기다리지 않는다', async () => {
    set([]);
    const made = await at(click('추가', { type: 'url', value: '/' }, text('커피 4,500원')));
    expect(made.cache!.steps.map((s) => s.action)).toEqual(['goto', 'click', 'assert_url', 'assert_text_visible']);
    set([]);
    const r = await replay(made);
    expect(r.status).toBe('passed');
    expect(r.durationMs).toBeLessThan(2500);
  });
  it('삭제는 한 번 통과하고, 이미 지워진 화면에서는 통과하지 않는다', async () => {
    set(['버스 1,500원']);
    const made = await at(click('삭제', { type: 'text_hidden', value: '버스 1,500원' }));
    expect(made.cache!.steps.map((s) => s.action)).toEqual(['goto', 'assert_text_visible', 'click', 'assert_text_hidden']);
    set(['버스 1,500원']);
    expect((await replay(made)).status).toBe('passed');
    expect(await replay(made)).toMatchObject({ status: 'failed', failedStep: 2 });
  });
});
