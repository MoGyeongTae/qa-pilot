import { describe, expect, it } from 'vitest';
import { FakeLlm, pass, refOf, run, type Move } from './helpers.js';

describe('실행 루프: 제한과 도구', () => {
  it('maxSteps에서 한 번 더 판정 기회를 주고 멈춘다', async () => {
    const llm = new FakeLlm(() => ['scroll', { direction: 'down' }]);
    const r = await run(llm, '/', { maxSteps: 3 });
    expect(r.status).toBe('max_steps');
    expect(r.steps).toHaveLength(4);
    expect(llm.seen).toHaveLength(4);
    const late = new FakeLlm((s) => (s.includes('최대 스텝') ? pass : ['scroll', { direction: 'down' }]));
    expect((await run(late, '/', { maxSteps: 2 })).status).toBe('passed');
  });
  it('타임아웃과 취소는 LLM 응답을 기다리지 않는다', async () => {
    const never = () => new FakeLlm(() => new Promise<Move>(() => {}));
    let t = Date.now();
    expect((await run(never(), '/', { timeoutMs: 4000 })).status).toBe('timeout');
    expect(Date.now() - t).toBeLessThan(8000);
    const c = new AbortController();
    const llm = new FakeLlm(() => { setTimeout(() => c.abort(), 100); return new Promise<Move>(() => {}); });
    t = Date.now();
    const r = await run(llm, '/', { signal: c.signal });
    expect(r.status).toBe('cancelled');
    expect(r.steps).toHaveLength(1);
    expect((await run(never(), '/', { signal: AbortSignal.abort() })).status).toBe('cancelled');
  });
  it('잘못된 도구 인자와 없는 ref는 오류로 돌려주고 계속한다', async () => {
    const llm = new FakeLlm((_s, t) => (t === 1 ? ['click', { ref: 'text=x' }] : t === 2 ? [['click', { ref: 'e99999' }], ['scroll', { direction: 'down' }]] : pass));
    const r = await run(llm);
    expect(r.status).toBe('passed');
    expect(llm.requests[2]!.messages.filter((m) => m.role === 'tool').flatMap((m) => m.results.map((x) => x.isError ?? false))).toEqual([true, true, true]);
    expect(r.steps.map((s) => s.status)).toEqual(['ok', 'error', 'ok']);
  });
  it('도구 없이 끝내면 한 번 재촉한 뒤 오류로 끝낸다', async () => {
    const llm = new FakeLlm(() => null);
    expect((await run(llm)).status).toBe('error');
    expect(llm.seen).toHaveLength(2);
  });
  it('스크린샷 도구는 이미지를 돌려준다', async () => {
    const llm = new FakeLlm((_s, t) => (t === 1 ? ['screenshot', {}] : pass));
    await run(llm, '/', { viewport: 'mobile' });
    const msg = llm.requests[1]!.messages.find((m) => m.role === 'tool')!;
    expect(msg.role === 'tool' && msg.results[0]!.image?.base64.length).toBeGreaterThan(1000);
  });
  it('confirm 대화상자는 기본 취소, 정책을 바꾸면 확인한다', async () => {
    const llm = new FakeLlm((s, t) =>
      t === 1 ? ['click', { ref: refOf(s, '버스 삭제') }]
        : t === 2 ? [['set_dialog_policy', { accept: true }], ['click', { ref: refOf(s, '버스 삭제') }]]
          : pass);
    await run(llm);
    expect(llm.seen[1]).toMatch(/confirm "버스 항목을 삭제할까요\?" → 취소/);
    expect(llm.seen[1]).toContain('버스 · 1,500원');
    expect(llm.seen[2]).not.toContain('버스 · 1,500원');
  });
});
