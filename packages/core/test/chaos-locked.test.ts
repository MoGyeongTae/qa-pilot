import { describe, expect, it } from 'vitest';
import { click, kinds, save, see, show, strike } from './chaos-helpers.js';

const err = { mode: 'api_error', statusCode: 500 } as const;
const done = [click('저장'), see('저장됨')];

describe('누른 뒤 진행 중으로 잠긴 버튼', () => {
  it.each([
    ['저장 중...', '저장', '저장'], ['등록중', '등록', '등록'], ['Saving…', 'Save', 'Save'], ['Submitting', 'Submit', 'Submit'], ['업로드 중 (1/3)', '올리기', '올리기'],
  ])('"%s"에서 멈추면 무한 로딩이다', async (busy, idle, name) => {
    show(save("if (!r.ok) return; out.textContent = '저장됨'; free();", busy, idle));
    const r = await strike(err, [click(name), see('저장됨')]);
    expect(r, r.summary).toMatchObject({ status: 'failed', chaos: { verdict: 'defect' } });
    expect(kinds(r)).toEqual(['stuck_loading']);
    expect(r.summary).toContain(`"${busy}" 상태로 잠긴 채`);
  }, 60_000);
  it('버튼을 새로 그리거나, Enter로 보내거나, Shadow DOM 안이어도 찾는다', async () => {
    show(`<div id="box"><button onclick="box.innerHTML = '<button disabled><i></i>저장 중</button>'; fetch('/api/save', { method: 'POST' })">저장</button></div>`);
    expect(kinds(await strike(err, done))).toEqual(['stuck_loading']);
    show(`<form><input aria-label="이름"><button id="b">저장</button></form><script>document.forms[0].onsubmit = (e) => { e.preventDefault(); b.disabled = true; b.textContent = '저장 중'; fetch('/api/save', { method: 'POST' }); };</script>`);
    expect(kinds(await strike(err, [{ action: 'press', intent: '보내기', locator: { by: 'role', value: 'textbox', name: '이름' }, value: 'Enter' }, see('저장됨')]))).toEqual(['stuck_loading']);
    show(`<x-a></x-a><script>const s = document.querySelector('x-a').attachShadow({ mode: 'open' }); s.innerHTML = '<button>저장</button>'; const b = s.firstChild; b.onclick = () => { b.setAttribute('aria-disabled', 'true'); b.textContent = '저장 중'; fetch('/api/save', { method: 'POST' }); };</script>`);
    expect(kinds(await strike(err, done))).toEqual(['stuck_loading']);
  }, 120_000);
});
