import { describe, expect, it } from 'vitest';
import { app, click, json, kinds, see, show, sites, strike } from './chaos-helpers.js';

const dbl = { mode: 'double_click' } as const;
const posts = () => sites.own.seen.filter((s) => s.method === 'POST');
const order = (guard: string, init = "{ method: 'POST', body: JSON.stringify({ item: 1 }) }") => `<button id="b">주문하기</button><p id="out"></p><script>
  b.onclick = async () => { ${guard}; const r = await fetch('/api/order', ${init}); out.textContent = '주문 완료'; };</script>`;

describe('더블클릭: 중복 요청', () => {
  it('막지 않은 버튼은 같은 변경 요청을 두 번 보내 실패한다', async () => {
    show(order(''));
    const r = await strike(dbl, [click('주문하기'), see('주문 완료')]);
    expect(r.status).toBe('failed');
    expect(kinds(r)).toEqual(['duplicate_mutation']);
    expect(r.chaos.duplicates).toMatchObject([{ stepIndex: 2, method: 'POST', path: '/api/order', count: 2 }]);
    expect(r.chaos.duplicates[0]!.intervalMs).toBeGreaterThanOrEqual(75);
    expect(r.chaos.duplicates[0]!.intervalMs).toBeLessThan(250);
    expect(posts()).toHaveLength(2);
  });
  it.each([
    ['disabled로 막음', 'b.disabled = true', 'disabled'],
    ['버튼을 없앰', 'b.remove()', 'removed'],
    ['로딩 막으로 덮음', "document.body.insertAdjacentHTML('beforeend', '<div style=\"position:fixed;inset:0\">잠시</div>')", 'covered'],
    ['확인 창을 띄움', "if (!confirm('주문할까요?')) { out.textContent = '주문 완료'; return; }", 'dialog'],
    ['처리 중이면 무시함', 'if (window.busy) return; window.busy = true', 'clicked'],
  ])('%s', async (_name, guard, outcome) => {
    show(order(guard));
    const r = await strike(dbl, [click('주문하기'), see('주문 완료')]);
    const pressed = outcome === 'clicked' ? 1 : 0;
    expect(r.summary).toMatch(pressed ? /^클릭 1번을 연달아 눌렀지만/ : /^2차 클릭 1번을 화면이 모두 막았고/);
    expect(r).toMatchObject({ status: 'passed', chaos: { verdict: 'resilient', applied: 1, pressed, duplicateCount: 0, clicks: [{ stepIndex: 2, outcome }] } });
    expect(posts().length).toBeLessThanOrEqual(1);
  });
  it('첫 요청이 끝나기를 기다렸다가 다시 보내도 중복이다', async () => {
    show(`<button id="b">저장</button><p id="out"></p><script>let q = Promise.resolve(); b.onclick = () => { q = q.then(() => fetch('/api/slow', { method: 'POST', body: '{}' })).then(() => { out.textContent = '저장됨'; }); };</script>`,
      (req, res) => req.url === '/api/slow' && (setTimeout(() => json(res, {}), 600), true));
    const r = await strike(dbl, [click('저장'), see('저장됨')]);
    expect(kinds(r)).toEqual(['duplicate_mutation']);
  });
  it('폼 제출(문서 이동 POST)과 multipart도 찾는다', async () => {
    const slow: typeof app.api = (req, res) => req.method === 'POST' && (setTimeout(() => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('접수됨'); }, 500), true);
    for (const enc of ['application/x-www-form-urlencoded', 'multipart/form-data']) {
      show(`<form method="post" action="/submit?q=1" enctype="${enc}"><input name="a" value="1"><button>신청</button></form>`, slow);
      const r = await strike(dbl, [click('신청'), see('접수됨')]);
      expect(r.chaos.duplicates, enc).toMatchObject([{ method: 'POST', path: '/submit', count: 2 }]);
      expect(posts()).toHaveLength(2);
    }
    show(`<form method="post" action="/submit" onsubmit="if (this.sent) return false; this.sent = true"><button>신청</button></form>`, slow);
    expect(await strike(dbl, [click('신청'), see('접수됨')])).toMatchObject({ status: 'passed', chaos: { duplicateCount: 0 } });
    expect(posts()).toHaveLength(1);
  });
  it('리다이렉트, 폴링, 재시도, 조회, 같은 멱등 키는 세지 않는다', async () => {
    const once = (js: string) => `<button id="b">저장</button><p id="out"></p><script>let n = 0; const post = (u, h = {}) => fetch(u, { method: 'POST', body: '{"a":1}', headers: h }); b.onclick = async () => { const nth = ++n; ${js}; out.textContent = '저장됨'; };</script>`;
    const pages: [string, string][] = [
      ['리다이렉트', "if (nth === 1) await post('/api/r307')"],
      ['폴링', "if (nth === 1) setInterval(() => post('/api/poll'), 600)"],
      ['재시도', "if (nth === 1) { for (let i = 0; i < 3; i++) { if ((await post('/api/fail')).ok) break; await new Promise((r) => setTimeout(r, 300)); } }"],
      ['GraphQL 조회', "await fetch('/graphql', { method: 'POST', body: JSON.stringify({ query: 'query A { a }' }) })"],
      ['검색', "await post('/api/search')"],
      ['같은 멱등 키', "await post('/api/pay', { 'Idempotency-Key': 'same' })"],
    ];
    for (const [name, js] of pages) {
      show(once(js), (req, res) => {
        if (req.url === '/api/r307') { res.writeHead(307, { location: '/api/r307b' }); res.end(); return true; }
        if (req.url === '/api/fail') { json(res, {}, 429); return true; }
        return false;
      });
      const r = await strike(dbl, [click('저장'), see('저장됨')]);
      expect(r, name).toMatchObject({ status: 'passed', chaos: { duplicateCount: 0, clicks: [{ outcome: 'clicked' }] } });
    }
  }, 90_000);
  it('GraphQL 변경은 세고, 본문이 다른 반복은 알리기만 한다', async () => {
    show(order('', "{ method: 'POST', body: JSON.stringify({ query: 'mutation { add }' }) }"));
    expect(kinds(await strike(dbl, [click('주문하기'), see('주문 완료')]))).toEqual(['duplicate_mutation']);
    show(order('', "{ method: 'POST', body: JSON.stringify({ at: performance.now() }) }"));
    const r = await strike(dbl, [click('주문하기'), see('주문 완료')]);
    expect(r).toMatchObject({ status: 'passed', chaos: { duplicateCount: 0 } });
    expect(r.chaos.notes.join()).toContain('본문만 다른 변경 요청');
  });
});

describe('더블클릭: 그 밖의 판정', () => {
  it.each([
    ['체크박스', '<label><input type="checkbox">동의</label>', click('동의', 'checkbox'), '상태가 바뀌는'],
    ['토글', '<button aria-pressed="false">알림</button>', click('알림'), '상태가 바뀌는'],
    ['수량', '<button aria-label="수량 늘리기">+</button>', click('수량 늘리기'), '수량'],
    ['결제', '<button>결제하기</button>', click('결제하기'), '되돌리기 어려워'],
    ['삭제', '<button>삭제</button>', click('삭제'), '되돌리기 어려워'],
  ])('%s는 한 번만 누르고 이유를 남긴다', async (_n, page, step, reason) => {
    show(`${page}<p id="out"></p><script>window.n = 0; document.querySelector('button,input').addEventListener('click', () => { window.n++; out.textContent = '눌림 ' + n; fetch('/api/n', { method: 'POST' }); });</script>`);
    const r = await strike(dbl, [step, see('눌림 1')]);
    expect(r).toMatchObject({ status: 'blocked', chaos: { verdict: 'not_applied', applied: 0, clicks: [{ outcome: 'skipped' }] } });
    expect(r.chaos.clicks[0]!.reason).toContain(reason);
    expect(posts()).toHaveLength(1);
  });
  it('토글처럼 되돌아가 다음 스텝이 안 되면 결함이 아니라 판정 불가다', async () => {
    show(`<button id="b">메뉴</button><p id="m" hidden>숨은 메뉴</p><script>b.onclick = () => { m.hidden = !m.hidden; };</script>`);
    expect(await strike(dbl, [click('메뉴'), see('숨은 메뉴')])).toMatchObject({ status: 'blocked', chaos: { verdict: 'inconclusive', findingCount: 0 } });
  });
  it('2차 클릭에서 난 예외, 5xx, 빈 화면을 구분하고 오류 기준을 꺼 두어도 잡는다', async () => {
    const twice = (js: string) => `<div id="root"><button id="b">저장</button><p id="out"></p></div><script>let n = 0; b.onclick = () => { out.textContent = '저장됨'; if (++n === 2) { ${js} } };</script>`;
    show(twice("throw new Error('두 번 눌림')"));
    const off = { failOnHardErrors: false, expectedErrors: [{ kind: 'pageerror' as const }] };
    expect(await strike(dbl, [click('저장'), see('저장됨')], off)).toMatchObject({ status: 'failed', chaos: { findings: [{ kind: 'pageerror', stepIndex: 2 }] } });
    show(twice("fetch('/api/boom')"), (req, res) => req.url === '/api/boom' && (json(res, {}, 500), true));
    expect(kinds(await strike(dbl, [click('저장'), see('저장됨')]))).toEqual(['http_5xx']);
    show(twice("root.innerHTML = ''"));
    expect(kinds(await strike(dbl, [click('저장'), see('저장됨')]))).toEqual(['blank_screen']);
  }, 60_000);
  it('필수 예상 오류가 나지 않아도 통과한다', async () => {
    show(order('b.disabled = true'));
    expect((await strike(dbl, [click('주문하기'), see('주문 완료')], { expectedErrors: [{ kind: 'http', status: 404, required: true }] })).status).toBe('passed');
  });
  it('공격 전에 실패하거나 난 예외는 결함으로 적지 않는다', async () => {
    show("<p>글</p><script>throw new Error('원래 있던 오류')</script>");
    const r = await strike(dbl, [see('없는 글')]);
    expect(r).toMatchObject({ status: 'blocked', chaos: { verdict: 'unrelated', findings: [] } });
    expect(r.diagnostics.some((d) => d.kind === 'pageerror')).toBe(true);
  });
  const pageAt = (path: string, body: string, ms = 0): typeof app.api => (req, res) => req.url === path && (setTimeout(() => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(body); }, ms), true);
  it.each([
    ['바로 열리는 링크', '<a href="/next">다음</a>', 0],
    ['늦게 열려 두 번 눌리는 링크', '<a href="/next">다음</a>', 500],
    ['주소만 바꾸는 SPA 링크', `<a href="/next">다음</a><script>document.querySelector('a').onclick = (e) => { e.preventDefault(); history.pushState(0, '', '/next'); document.body.innerHTML = '도착'; };</script>`, 0],
    ['조회 폼', '<form action="/next"><button>다음</button></form>', 0],
    ['로그만 보내는 링크', `<a href="/next" onclick="fetch('/api/log', { method: 'POST', body: '{}', keepalive: true })">다음</a>`, 300],
  ])('%s만 누르면 검증 불가로 끝내고 이유를 남긴다', async (name, page, ms) => {
    show(page, (req, res, body) => (req.url === '/next?' ? pageAt('/next?', '도착')(req, res, body) : pageAt('/next', '도착', ms)(req, res, body)));
    const r = await strike(dbl, [click('다음', name === '조회 폼' ? 'button' : 'link'), see('도착')]);
    expect(r, r.summary).toMatchObject({ status: 'blocked', chaos: { verdict: 'not_applied', applied: 0, pressed: 0, clicks: [{ outcome: 'skipped' }] } });
    expect(r.chaos.clicks[0]!.reason).toContain('화면만 옮기는');
  });
  it('변경 요청을 보내고 이동한 것은 막은 것이고, 옮겨 간 화면의 예외는 링크 클릭의 결함이 아니다', async () => {
    show(`<button id="b">저장</button><script>b.onclick = async () => { b.style.pointerEvents = 'none'; b.disabled = true; await fetch('/api/save', { method: 'POST', body: '1' }); location.href = '/next'; };</script>`, pageAt('/next', '도착'));
    expect(await strike(dbl, [click('저장'), see('도착')])).toMatchObject({ status: 'passed', chaos: { applied: 1, pressed: 0 } });
    show('<form method="post" action="/next"><button>저장</button></form>', pageAt('/next', '도착'));
    const form = await strike(dbl, [click('저장'), see('도착')]);
    expect(form.chaos.clicks[0]!.outcome).not.toBe('skipped');
    expect(form.chaos.applied).toBe(1);
    show('<a href="/next">다음</a>', pageAt('/next', "도착<script>throw new Error('원래 나는 예외')</script>"));
    expect(await strike(dbl, [click('다음', 'link'), see('도착')])).toMatchObject({ status: 'blocked', chaos: { verdict: 'not_applied', findings: [] } });
  }, 60_000);
  it('클릭마다 보내는 로그는 결함으로 세지 않고 알린다. 함께 나간 중복 주문은 센다', async () => {
    const both = (guard: string) => `<button id="b">주문하기</button><p id="out"></p><script>b.onclick = async () => { fetch('/api/log', { method: 'POST', body: '{"event":"click"}' }); ${guard}; await fetch('/api/order', { method: 'POST', body: '1' }); out.textContent = '주문 완료'; };</script>`;
    show(both('if (window.busy) return; window.busy = true'));
    const ok = await strike(dbl, [click('주문하기'), see('주문 완료')]);
    expect(ok).toMatchObject({ status: 'passed', chaos: { verdict: 'resilient', duplicateCount: 0 } });
    expect(ok.chaos.notes.join()).toContain('POST /api/log');
    expect(posts().map((s) => s.url).sort()).toEqual(['/api/log', '/api/log', '/api/order']);
    show(both(''));
    expect((await strike(dbl, [click('주문하기'), see('주문 완료')])).chaos.duplicates).toMatchObject([{ path: '/api/order' }]);
  }, 60_000);
  it('본문과 해시는 어디에도 남기지 않는다', async () => {
    show(order('', "{ method: 'POST', body: 'PRIVATE-BODY' }"));
    const text = JSON.stringify(await strike(dbl, [click('주문하기'), see('주문 완료')]));
    expect(text).not.toContain('PRIVATE-BODY');
    expect(text).not.toMatch(/[0-9a-f]{64}/);
  });
});
