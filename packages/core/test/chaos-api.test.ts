import { describe, expect, it } from 'vitest';
import type { ChaosConfig } from '../src/index.js';
import { click, json, kinds, list, see, show, sites, strike } from './chaos-helpers.js';
import { holds, html, recorder } from './auth-headers-helpers.js';

const err = { mode: 'api_error', statusCode: 500 } as const;
const wait = (delayMs: 1500 | 3000 | 5000 = 1500) => ({ mode: 'api_delay', delayMs }) as const;
const hits = (path: string) => sites.own.of(path).length;

describe('API 오류 주입', () => {
  it.each([500, 429] as const)('%i: 안내 화면을 보여 주면 통과하고 서버에는 닿지 않는다', async (statusCode) => {
    show(list("root.insertAdjacentHTML('beforeend', '<p role=alert>불러오지 못했습니다. 다시 시도</p>')"));
    const r = await strike({ mode: 'api_error', statusCode }, [see('상품 커피')]);
    expect(r).toMatchObject({ status: 'passed', chaos: { verdict: 'resilient', applied: 1, errorNoticeDetected: true, requests: [{ method: 'GET', path: '/api/items', status: statusCode }] } });
    expect(hits('/api/items')).toBe(0);
    expect(r.diagnostics.filter((d) => d.kind === 'http')).toMatchObject([{ status: statusCode, exempt: 'chaos_injected' }]);
    expect(JSON.stringify(r.diagnostics)).toContain('QA_PILOT_CHAOS_INJECTED');
  });
  it('예외와 빈 화면을 구분해 실패로 본다', async () => {
    show(list("throw new Error('목록 처리 실패')"));
    expect(kinds(await strike(err, [see('상품 커피')], { failOnHardErrors: false }))).toEqual(['pageerror']);
    show(list("root.innerHTML = ''"));
    const blank = await strike(err, [see('상품 커피')]);
    expect(blank.status).toBe('failed');
    expect(kinds(blank)).toEqual(['blank_screen']);
    expect(blank.steps.at(-1)).toMatchObject({ title: '공격 뒤 화면 확인', status: 'error', screenshot: expect.any(String) });
  }, 60_000);
  it('주입한 것이 없으면 검증 불가다. 정적 파일, 외부 API, 문서는 건드리지 않는다', async () => {
    show(`<link rel="stylesheet" href="/a.css"><script src="/a.js"></script><img src="/a.png"><p id="out">글</p><script>fetch('${sites.ext.url}/api').then((r) => r.json()).then((a) => { out.textContent = a[0]; });</script>`);
    const r = await strike(err, [see('외부')]);
    expect(r).toMatchObject({ status: 'blocked', chaos: { verdict: 'not_applied', applied: 0 } });
    expect(r.summary).toContain('주입 대상 API 없음 (0건)');
    for (const p of ['/', '/a.css', '/a.js', '/a.png']) expect(hits(p), p).toBe(1);
    expect(sites.ext.of('/api')).toHaveLength(1);
  });
  it('주입 전에 난 실패는 결함으로 적지 않고, 시작 화면이 안 열리면 실행 오류다', async () => {
    show('<p>글</p>');
    expect(await strike(err, [see('없는 글')])).toMatchObject({ status: 'blocked', chaos: { verdict: 'unrelated' } });
    expect(await strike(err, [see('x')], { baseUrl: 'http://127.0.0.1:1' })).toMatchObject({ status: 'error', chaos: { verdict: 'unrelated' } });
  }, 60_000);
  it('first_api는 실행 전체에서 처음 한 건만 바꾼다', async () => {
    show(list("root.insertAdjacentHTML('beforeend', '<a href=\"/two\">다시</a>')"));
    const r = await strike({ ...err, target: 'first_api' }, [click('다시', 'link'), see('상품 커피')]);
    expect(r).toMatchObject({ status: 'passed', chaos: { applied: 1 } });
    expect(hits('/api/items')).toBe(1);
  });
});

describe('API 지연', () => {
  it('기다려 주면 통과한다. 요청은 바로 서버에 닿고, 주입한 지연을 사이트의 지연으로 적지 않는다', async () => {
    let at = 0;
    const began = Date.now();
    show(`<div id="out">준비</div><script>(async () => { for (let i = 0; i < 3; i++) await fetch('/api/items?n=' + i + '&token=SECRET12'); out.textContent = '상품'; })();</script>`, () => { at ||= Date.now(); });
    const r = await strike(wait(5000), [see('상품')], { slowApiMs: 1000 });
    expect(r, r.summary).toMatchObject({ status: 'passed', chaos: { verdict: 'resilient', applied: 3 } });
    expect(r.diagnostics.filter((d) => d.kind === 'slow')).toEqual([]);
    expect(r.chaos.requests).toHaveLength(3);
    for (const q of r.chaos.requests) { expect(q).toMatchObject({ method: 'GET', path: '/api/items', injectedMs: 5000 }); expect(q.durationMs).toBeGreaterThanOrEqual(4990); }
    expect(JSON.stringify(r.chaos)).not.toContain('SECRET12');
    expect(at - began).toBeLessThan(5000);
  }, 60_000);
  it('사이트 자체가 느린 것은 그대로 적는다', async () => {
    show(list(''), (req, res) => req.url === '/api/items' && (setTimeout(() => json(res, ['커피']), 1200), true));
    const r = await strike(wait(), [see('상품 커피')], { slowApiMs: 1000 });
    const slow = r.diagnostics.filter((d) => d.kind === 'slow');
    expect(slow).toHaveLength(1);
    expect(slow[0]!.durationMs).toBeLessThan(2000);
  });
  it('스스로 제한 시간을 두고 무너지면 예외로, 끝내 나오지 않으면 스텝 실패로 잡는다', async () => {
    show(`<h1>목록</h1><p id="out"></p><script>fetch('/api/items', { signal: AbortSignal.timeout(800) }).then(() => { out.textContent = '상품'; });</script>`);
    const r = await strike(wait(), [see('상품')]);
    expect(r.status).toBe('failed');
    expect(kinds(r).sort()).toEqual(['pageerror', 'step_failed']);
    show(`<h1>목록</h1><p id="out"></p><script>const t = setTimeout(() => { window.late = true; }, 800); fetch('/api/items').then(() => { if (!window.late) out.textContent = '상품'; });</script>`);
    expect(kinds(await strike(wait(), [see('상품')]))).toEqual(['step_failed']);
  }, 60_000);
  it('지연하는 동안 화면을 떠나도 변경 요청은 서버에 닿는다', async () => {
    show(`<button id="b">저장</button><script>b.onclick = () => { fetch('/api/save', { method: 'POST', body: '1' }); setTimeout(() => { location.href = '/done'; }, 300); };</script>`, (req, res) => req.url === '/done' && (html(res, '도착'), true));
    expect((await strike(wait(3000), [click('저장'), see('도착')])).status).toBe('passed');
    expect(hits('/api/save')).toBe(1);
  }, 60_000);
  it('취소와 시간 초과 때 기다리던 타이머가 실행을 붙잡지 않는다', async () => {
    show(list(''));
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 2500);
    const began = Date.now();
    expect(await strike(wait(5000), [see('상품 커피')], { signal: stop.signal })).toMatchObject({ status: 'cancelled', chaos: { verdict: 'inconclusive', findings: [] } });
    expect(Date.now() - began).toBeLessThan(5000);
  });
});

describe('인증 헤더와 함께', () => {
  const TOKEN = 'tok-9f8e7d6c5b';
  it.each<[string, ChaosConfig]>([['지연', wait()], ['첫 API 오류', { ...err, target: 'first_api' }]])('%s: 302, 307, 308로 외부에 보내도, 외부 iframe과 새 창에서도 값이 새지 않는다', async (_name, chaos) => {
    const evil = await recorder((_req, res) => html(res, `<script>fetch('${sites.own.url}/api/from-frame', { mode: 'no-cors' }).catch(() => {}); fetch('/api/evil').catch(() => {});</script>`));
    try {
      const go = (n: number) => fetchSafe(`/api/go${n}`);
      show(`<h1>화면</h1><p id="out"></p><iframe src="${evil.url}/"></iframe><button id="b">새 창</button><script>
        b.onclick = () => window.open('/pop'); (async () => { await ${fetchSafe('/api/first')}; await ${go(302)}; await ${go(307)}; await ${go(308)}; out.textContent = '끝'; })();</script>`, (req, res) => {
        const code = /^\/api\/go(\d+)/.exec(req.url!)?.[1];
        if (code) { res.writeHead(Number(code), { location: `${sites.ext.url}/landed${code}` }); res.end(); return true; }
        if (req.url === '/pop') { html(res, "<p>새 창 화면</p><script>fetch('/api/pop')</script>"); return true; }
        return false;
      });
      const r = await strike(chaos, [see('끝'), click('새 창'), see('새 창 화면')], { extraHeaders: { origin: sites.own.url, headers: { Authorization: `Bearer ${TOKEN}` } } });
      expect(r.status, r.summary).toBe('passed');
      for (const code of [302, 307, 308]) { expect(hits(`/api/go${code}`)).toBe(1); expect(sites.ext.of(`/landed${code}`)).toHaveLength(1); }
      expect([...sites.ext.seen, ...evil.seen].filter((s) => holds(s, TOKEN))).toEqual([]);
      for (const p of ['/', '/api/go302', '/api/pop']) expect(sites.own.of(p)[0]!.headers.authorization, p).toBe(`Bearer ${TOKEN}`);
      expect(sites.own.of('/api/from-frame').every((s) => s.headers.authorization === undefined)).toBe(true);
      expect(hits('/api/first')).toBe(chaos.mode === 'api_error' ? 0 : 1);
      expect(JSON.stringify(r)).not.toContain(TOKEN);
      expect(r.chaos.requests.some((q) => /landed|evil/.test(q.path))).toBe(false);
    } finally { await evil.close(); }
  }, 60_000);
});
const fetchSafe = (path: string) => `fetch('${path}').then((r) => r.text()).catch(() => {})`;
