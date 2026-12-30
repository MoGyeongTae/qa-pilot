import { describe, expect, it } from 'vitest';
import { FakeLlm, pass, refOf, run, type Move } from './helpers.js';

describe('실행 루프: 판정과 에러 수집', () => {
  it('지출을 추가하고 통과 판정한다', async () => {
    const llm = new FakeLlm((s, t) =>
      t === 1 ? [['fill', { ref: refOf(s, '항목명'), value: '커피' }], ['fill', { ref: refOf(s, '금액'), value: '4500' }], ['click', { ref: refOf(s, 'button "지출 추가"') }]]
        : s.includes('커피 · 4,500원') ? pass : ['finish', { verdict: 'fail', summary: '없음' }]);
    const steps: number[] = [];
    const r = await run(llm, '/', { onStep: (s) => steps.push(s.index) });
    expect(r).toMatchObject({ status: 'passed', aiVerdict: 'pass', usage: { llmCalls: 2, inputTokens: 20 } });
    expect(steps).toEqual([1, 2, 3, 4, 5]);
    expect(r.steps[3]!.action.locator).toContain('getByRole');
    expect(r.steps.every((s) => s.screenshot)).toBe(true);
  });
  it('AI가 통과라 해도 5xx·예외가 있으면 실패 처리하고 증거를 남긴다', async () => {
    const script = (s: string, t: number): Move | Move[] =>
      t === 1 ? [['fill', { ref: refOf(s, '항목명'), value: '음수' }], ['fill', { ref: refOf(s, '금액'), value: '-5000' }], ['click', { ref: refOf(s, 'button "지출 추가"') }]] : pass;
    const r = await run(new FakeLlm(script));
    expect(r).toMatchObject({ status: 'failed', aiVerdict: 'pass' });
    const http = r.diagnostics.find((d) => d.kind === 'http')!;
    expect(http).toMatchObject({ status: 500, method: 'POST', stepIndex: 4, firstParty: true });
    expect(http.requestBody).toContain('-5000');
    expect(http.responseBody).toContain('amount must be positive');
    expect(r.diagnostics.some((d) => d.kind === 'pageerror' && d.message.includes('TypeError'))).toBe(true);
    expect(r.diagnostics.some((d) => d.kind === 'console' && d.message.includes('저장 실패 응답'))).toBe(true);
    expect((await run(new FakeLlm(script), '/', { failOnHardErrors: false })).status).toBe('passed');
  });
  it('4xx·지연·콘솔 오류를 스텝별로 수집하고, 4xx 기준을 껐으면 판정을 뒤집지 않는다', async () => {
    const r = await run(new FakeLlm((s, t) => (t === 1 ? [['click', { ref: refOf(s, '느린 API') }], ['click', { ref: refOf(s, '없는 API') }], ['click', { ref: refOf(s, '콘솔 에러') }], ['wait', { seconds: 0.5 }]] : pass)), '/errors', { slowApiMs: 500, failOn4xx: false });
    expect(r.status).toBe('passed');
    expect(r.diagnostics.find((d) => d.kind === 'slow')).toMatchObject({ stepIndex: 2 });
    const missing = r.diagnostics.find((d) => d.status === 404)!;
    expect(missing.stepIndex).toBe(3);
    expect(missing.url).not.toContain('abcd1234');
    expect(r.diagnostics.find((d) => d.kind === 'console')).toMatchObject({ stepIndex: 4, message: '의도한 콘솔 에러' });
  });
});
