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
  it.each([
    ['label', { by: 'label', value: '색 고르기' }, '<div class="b" aria-label="색 고르기" onclick="done()"></div>', 'cursor=pointer', 'click'],
    ['placeholder', { by: 'placeholder', value: '받는 사람' }, '<input aria-label="값" placeholder="보내는 사람"><input aria-label="값" placeholder="받는 사람" oninput="done()">', 'textbox "값" [ref=LAST', 'fill'],
    ['text', { by: 'text', value: '자세히 보기' }, '<div class="b" onclick="done()">자세히 보기</div>', 'cursor=pointer', 'click'],
    ['testId', { by: 'testId', value: 'card' }, '<div class="b" data-testid="card" onclick="done()"><p>가</p><p>나</p></div>', 'cursor=pointer', 'click'],
  ] as const)('%s로 저장하고 다시 찾는다', async (_by, locator, body, needle, action) => {
    const html = (before: string) => `<style>.b{cursor:pointer;width:80px;min-height:40px}</style>${before}${body}<p id="r"></p><script>const done = () => { r.textContent = '반응함'; }</script>`;
    web.html = () => html('');
    const r = await at(new FakeLlm((s, t) => {
      if (t > 1) return passWith(text('반응함'));
      const ref = needle.endsWith('LAST') ? refOf(s.split('\n').filter((l) => l.includes('textbox')).at(-1)!, 'textbox') : refOf(s, needle);
      return action === 'fill' ? ['fill', { ref, value: '홍길동' }] : ['click', { ref }];
    }));
    expect(r.cache?.steps[1]!.locator ?? r.cacheSkipReason).toEqual(locator);
    web.html = () => html('<div>새로 생긴 줄</div>'); // 위치가 바뀌어도 찾는다
    expect((await replay(r)).status).toBe('passed');
  });
  it('요소 표시 검증(assert_visible)을 저장하고, 요소가 없으면 재실행이 실패한다', async () => {
    const html = (tag: string) => `<button onclick="r.innerHTML='<${tag}>주문 완료</${tag}>'">주문</button><div id="r"></div>`;
    web.html = () => html('h2');
    const r = await at(new FakeLlm((s, t) => (t === 1 ? ['click', { ref: refOf(s, 'button "주문"') }] : passWith({ type: 'element_visible', value: refOf(s, 'heading "주문 완료"') }))));
    expect(r.cache!.steps[2]).toMatchObject({ action: 'assert_visible', locator: { by: 'role', value: 'heading', name: '주문 완료' } });
    expect((await replay(r)).status).toBe('passed');
    web.html = () => html('p');
    expect(await replay(r)).toMatchObject({ status: 'failed', failedStep: 3, summary: expect.stringContaining('찾지 못했습니다') });
    web.html = () => `<h2>주문 완료</h2>${html('p')}`; // 이미 보이면 판별할 수 없다
    expect(await replay(r)).toMatchObject({ status: 'blocked', failedStep: 2 });
  });
  it('iframe·CSS도 실제 요소를 가리킨다', async () => {
    const inner = `<button onclick="parent.r.textContent='안쪽 눌림'">안쪽</button>`;
    web.html = () => `<input placeholder="검색어" oninput="r.textContent='찾는 말 '+this.value">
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
