import { describe, expect, it } from 'vitest';
import { click, json, kinds, save, see, show, strike } from './chaos-helpers.js';
import { html } from './auth-headers-helpers.js';

const err = { mode: 'api_error', statusCode: 500 } as const;
const wait = { mode: 'api_delay', delayMs: 1500 } as const;
const done = [click('저장'), see('저장됨')];

describe('멈춘 것이 아닌 잠긴 버튼', () => {
  it.each([
    ['오류 뒤 다시 누를 수 있게 돌아옴', save("free(); if (!r.ok) { out.textContent = '저장하지 못했습니다'; return; } out.textContent = '저장됨';")],
    ['재시도 끝에 풀림', save("for (const ms of [1000, 2000, 4000]) { if (r.ok) break; await new Promise((f) => setTimeout(f, ms)); r = await fetch('/api/save', { method: 'POST', body: '1' }); } free(); out.textContent = '실패';")],
    ['원래 잠긴 버튼', save('free();') + '<button disabled>판매 중</button><button disabled>처리 중...</button>'],
    ['누른 뒤 나타난 정상 버튼', save("free(); out.innerHTML = '<button disabled>판매 중</button><button disabled>배송 중</button>';")],
    ['누른 버튼 자리에 나온 다른 상태', save("b.outerHTML = '<button disabled>예약 접수 중</button>';")],
    ['끝난 상태를 나타내는 말', save('', '구독 중', '저장')],
  ])('%s: 결함이 아니다', async (_n, page) => {
    show(page);
    const r = await strike(err, done);
    expect(r, r.summary).toMatchObject({ status: 'passed', chaos: { verdict: 'resilient', findings: [] } });
  }, 60_000);
  it('서버에 남은 상태라 다시 열어도 잠겨 있으면 결함으로 세지 않고 알린다', async () => {
    let sent = false;
    show('', (req, res) => {
      if (req.url === '/api/ping') return false;
      if (req.url === '/' ) { html(res, sent ? '<button disabled>승인 요청 중</button>' : `<button id="b">저장</button><script>b.onclick = () => { b.disabled = true; b.textContent = '승인 요청 중'; fetch('/sent').then(() => fetch('/api/ping')); };</script>`); return true; }
      if (req.url === '/sent') { sent = true; json(res, {}); return true; }
      return false;
    });
    const r = await strike({ ...wait }, [click('저장'), see('승인 요청 중')]);
    expect(r, r.summary).toMatchObject({ status: 'passed', chaos: { findings: [] } });
    expect(r.chaos.notes.join()).toContain('"승인 요청 중" 상태로 잠긴 채');
  }, 60_000);
  it('지연 공격: 응답 뒤에 풀리면 통과, 늦은 응답을 버려 멈추면 확인 문구가 보여도 실패다', async () => {
    show(save("free(); out.textContent = '저장됨';"));
    expect((await strike(wait, done)).status).toBe('passed');
    show(save("out.textContent = '저장됨'; if (performance.now() - t > 1000) return; free();").replace('b.disabled = true;', 'const t = performance.now(); b.disabled = true;'));
    const r = await strike(wait, done);
    expect(r).toMatchObject({ status: 'failed' });
    expect(kinds(r)).toEqual(['stuck_loading']);
  }, 60_000);
});
