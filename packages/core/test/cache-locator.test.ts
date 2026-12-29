import { describe, expect, it } from 'vitest';
import { at, passWith, replay, text, web } from './cache-helpers.js';
import { FakeLlm, refOf, type Move } from './helpers.js';

describe('로케이터', () => {
  it('같은 이름이 여럿이면 속한 줄로 구분하고, 순서가 바뀌어도 같은 줄을 찾는다', async () => {
    const rows = (names: string[]) => `<ul>${names.map((n) => `<li><span>${n}</span> <button onclick="r.textContent='${n} 삭제됨'">삭제</button></li>`).join('')}</ul><p id="r"></p>`;
    web.html = () => rows(['사과', '배', '감']);
    const r = await at(new FakeLlm((s, t) => (t === 1 ? ['click', { ref: refOf(s.slice(s.indexOf('배')), 'button "삭제"') }] : passWith(text('배 삭제됨')))));
    expect(r.cache!.steps[1]!.locator).toEqual({ by: 'role', value: 'button', name: '삭제', within: { selector: 'li', hasText: '배 삭제' } });
    web.html = () => rows(['감', '귤', '사과', '배']);
    expect((await replay(r)).status).toBe('passed');
  });
  it('구분할 문구가 없으면 순번과 개수를 저장하고, 개수가 달라지면 실패한다', async () => {
    const dots = (n: number) => `${Array.from({ length: n }, (_, i) => `<div><button onclick="r.textContent='${i + 1}번 열림'">⋯</button></div>`).join('')}<p id="r"></p>`;
    web.html = () => dots(3);
    const r = await at(new FakeLlm((s, t) => (t === 1 ? ['click', { ref: refOf(s.split('\n').filter((l) => l.includes('button')).slice(1).join('\n'), 'button') }] : passWith(text('2번 열림')))));
    expect(r.cache!.steps[1]!.locator).toMatchObject({ by: 'role', nth: 1, count: 3 });
    expect((await replay(r)).status).toBe('passed');
    web.html = () => dots(4);
    expect(await replay(r)).toMatchObject({ status: 'failed', failedStep: 2 });
  });
  it('label·placeholder·testId·iframe·CSS도 실제 요소를 가리킨다', async () => {
    const inner = `<button onclick="parent.r.textContent='안쪽 눌림'">안쪽</button>`;
    web.html = () => `<input placeholder="검색어" oninput="r.textContent='찾는 말 '+this.value"><div data-testid="card" onclick="r.textContent='카드 눌림'"><span>가</span><span>나</span></div>
      <div class="x" style="cursor:pointer;width:20px;height:20px;background:red" onclick="r.textContent='빨강 눌림'"></div><iframe title="안쪽 문서" srcdoc="${inner.replaceAll('"', '&quot;')}"></iframe><p id="r"></p>`;
    const by: string[] = [];
    for (const [needle, move, result] of [
      ['textbox', (ref: string): Move => ['fill', { ref, value: '우산' }], '찾는 말 우산'],
      ['button "안쪽"', (ref: string): Move => ['click', { ref }], '안쪽 눌림'],
      ['cursor=pointer', (ref: string): Move => ['click', { ref }], '빨강 눌림'],
    ] as const) {
      const r = await at(new FakeLlm((s, t) => (t === 1 ? move(refOf(s, needle)) : passWith(text(result)))));
      expect([needle, r.cacheSkipReason]).toEqual([needle, undefined]);
      const l = r.cache!.steps[1]!.locator!;
      by.push(`${l.by}${l.frame ? ` in ${l.frame.join()}` : ''}`);
      expect((await replay(r)).status).toBe('passed');
    }
    expect(by).toEqual(['role', 'role in iframe[title="안쪽 문서"]', 'css']);
  });
});
