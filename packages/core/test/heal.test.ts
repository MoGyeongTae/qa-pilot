import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { banned } from './cache-helpers.js';
import { dir, refOf } from './helpers.js';
import { buttons, cacheOf, click, Healer, healRun, pick, role, see } from './heal-helpers.js';

const cache = cacheOf(click('저장'), see('저장 완료'));

describe.concurrent('요소를 다시 찾아 이어서 실행한다', () => {
  it('문구와 위치가 바뀌면 AI 1회로 통과하고 변경을 제안한다', async () => {
    const html = `<main><section>${buttons(['취소', '취소됨'], ['보관하기', '저장 완료'])}</section></main>`;
    const before = structuredClone(cache);
    const llm = pick('button "보관하기"');
    const asked: number[] = [];
    const artifactsDir = join(dir, 'heal-1');
    const r = await healRun(html, llm, cache, { artifactsDir, onHeal: (i) => asked.push(i) });
    expect(r).toMatchObject({ status: 'passed', executionMode: 'self-healed', usage: { llmCalls: 1, inputTokens: 100, outputTokens: 20 } });
    expect(r.heals).toEqual([{
      stepIndex: 2, intent: '저장 클릭', beforeLocator: role('button', '저장'), beforeText: 'button "저장"', afterLocator: role('button', '보관하기'), afterText: 'button "보관하기"',
      reason: '이름이 바뀌었습니다.', screenshot: 'heal-02.jpg', box: expect.any(Object),
    }]);
    expect(existsSync(join(artifactsDir, 'heal-02.jpg'))).toBe(true);
    expect(r.proposedCache).toEqual({ ...before, steps: [before.steps[0], { ...before.steps[1], locator: role('button', '보관하기') }, before.steps[2]] });
    expect(cache).toEqual(before);
    expect(r.cache).toBeUndefined();
    expect(r.summary).toMatch(/3개 중 1개는 AI가 요소를 다시 찾아/);
    expect(r.steps[1]!.action.locator).toBe('button "보관하기"');
    expect(asked).toEqual([2]);
    // 제안한 캐시는 AI 없이 통과한다.
    const again = banned();
    expect(await healRun(html, again, r.proposedCache!)).toMatchObject({ status: 'passed', executionMode: 'cached', usage: { llmCalls: 0 } });
    expect(again.calls).toBe(0);
  });
  it('AI에는 화면, 기존 요소, 의도, 케이스만 보내고 입력값과 비밀번호는 보내지 않는다', async () => {
    const html = `<input type="password" value="pw-in-page-1"><p>pw-in-page-1</p><label>제목 <input oninput="r.textContent='입력됨'"></label><p id="r"></p>`;
    const fill = { action: 'fill' as const, intent: '이름 입력', locator: role('textbox', '이름'), value: '보내면 안 되는 값' };
    const llm = pick('textbox "제목"', { reason: `바뀜\n<b>x</b> sk-abcdefgh12345 ${'가'.repeat(400)}` });
    const r = await healRun(html, llm, cacheOf(fill, see('입력됨')));
    expect(r).toMatchObject({ status: 'passed', executionMode: 'self-healed' });
    expect(r.proposedCache!.steps[1]).toEqual({ ...fill, locator: role('textbox', '제목') });
    const [prompt] = llm.prompts;
    expect(prompt).toContain('기존 요소: textbox "이름"');
    expect(prompt).toContain('검증 내용: 저장하면 완료 문구가 보인다');
    expect(prompt).toMatch(/<(page_data_[0-9a-f]+)>\n의도: 이름 입력[\s\S]*<\/\1>[\s\S]*현재 화면\n<\1>/);
    expect(prompt).not.toMatch(/보내면 안 되는 값|pw-in-page-1/);
    expect(r.heals![0]!.reason).toMatch(/^바뀜 <b>x<\/b> •+ 가+… \(\d+자 생략\)$/);
  });
  it('두 스텝까지 복구하고, 세 번째는 AI를 부르지 않고 강제 재실행을 안내한다', async () => {
    const page = (n: number) => `<div id="d"><button onclick="go(${n})">새 버튼 ${n}</button></div>`;
    const html = `${page(1)}<p id="r"></p><script>const go = (n) => { r.textContent = '단계 ' + n; d.innerHTML = '<button onclick="go(' + (n + 1) + ')">새 버튼 ' + (n + 1) + '</button>'; };</script>`;
    const next = () => new Healer((s) => ({ status: 'found', ref: refOf(s, 'button "새 버튼') }));
    const [two, three] = [next(), next()];
    // 8초 대기가 모두 5번이라, 차례로 돌리면 부하가 없어도 시간 제한에 닿는다.
    const [ok, r] = await Promise.all([
      healRun(html, two, cacheOf(click('일'), click('이'), see('단계 2'))),
      healRun(html, three, cacheOf(click('일'), click('이'), click('삼'), see('단계 3'))),
    ]);
    expect(ok).toMatchObject({ status: 'passed', executionMode: 'self-healed', usage: { llmCalls: 2 } });
    expect(ok.heals!.map((h) => [h.stepIndex, h.afterText])).toEqual([[2, 'button "새 버튼 1"'], [3, 'button "새 버튼 2"']]);
    expect(r).toMatchObject({ status: 'failed', failedStep: 4, executionMode: 'cached', usage: { llmCalls: 2 } });
    expect(r.summary).toMatch(/2스텝까지만.*AI로 강제 재실행/);
    expect(r.proposedCache).toBeUndefined();
    expect(r.heals).toHaveLength(2);
    expect(three.requests).toHaveLength(2);
  });
  it('같은 이름이 늘어나 모호해지면 AI가 고른 하나로 특정한다', async () => {
    const html = `<section aria-label="다른 곳">${'<button>저장</button>'}</section><form onsubmit="return false">${buttons(['저장', '저장 완료'])}</form>`;
    const r = await healRun(html, new Healer((s) => ({ status: 'found', ref: [...s.matchAll(/button "저장" \[ref=(e\d+)\]/g)][1]![1] })), cache);
    expect(r).toMatchObject({ status: 'passed', executionMode: 'self-healed' });
    expect(r.heals![0]!.afterText).not.toBe(r.heals![0]!.beforeText);
  });
});

describe.concurrent('복구한 뒤 실패하면 제안하지 않는다', () => {
  it('검증 실패', async () => {
    const html = buttons(['보관하기', '저장 실패']);
    const r = await healRun(html, pick('보관하기'), cache);
    expect(r).toMatchObject({ status: 'failed', failedStep: 3, executionMode: 'cached', usage: { llmCalls: 1 }, heals: [{ stepIndex: 2, afterText: 'button "보관하기"' }] });
    expect(r.proposedCache).toBeUndefined();
    expect(r.summary).toMatch(/자가복구한 스텝: 2번.*기존 캐시를 그대로/);
  });
  it.each(["fetch('/boom')", 'setTimeout(()=>{throw new Error(1)})'])('확정 에러: %s', async (bug) => {
    const html = `<button onclick="${bug};r.textContent='저장 완료'">보관하기</button><p id="r"></p>`;
    const r = await healRun(html, pick('보관하기'), cache);
    expect(r).toMatchObject({ status: 'failed', executionMode: 'cached' });
    expect(r.summary).toContain('확정 에러 1건');
    expect(r.proposedCache).toBeUndefined();
    expect(r.heals).toHaveLength(1);
  });
});
