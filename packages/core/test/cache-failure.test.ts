import { beforeAll, describe, expect, it } from 'vitest';
import type { CaseRunResult } from '../src/index.js';
import { at, banned, passWith, replay, text, web } from './cache-helpers.js';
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
