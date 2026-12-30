import { chromium } from 'playwright';
import { afterAll, describe, expect, it } from 'vitest';
import { HeaderGate } from '../src/authHeaders.js';
import { crawlSite, launchBrowser, type RunCaseOptions } from '../src/index.js';
import { html, holds, recorder, type Handler, type Recorder } from './auth-headers-helpers.js';
import { FakeLlm, pass, run } from './helpers.js';

const TOKEN = 'tok-3f9a7c51e2d84b06';
const HEADERS = { Authorization: `Bearer ${TOKEN}`, 'X-Tenant-Key': 'tenant-9f2c7a11' };
const open: Recorder[] = [];
// 동시에 도는 테스트가 있어, 하나가 끝날 때 닫으면 다른 테스트의 서버까지 닫힌다.
afterAll(async () => { await Promise.all(open.splice(0).map((s) => s.close())); });
const serve = async (h: Handler) => { const s = await recorder(h); open.push(s); return s; };
const extra = (origin: string) => ({ origin, headers: HEADERS });
const wait = (seconds: number) => ['wait', { seconds }] as ['wait', Record<string, unknown>];
/** 화면을 열고 잠시 기다린 뒤 통과로 끝낸다. */
const visit = (own: Recorder, path = '/', options: Partial<RunCaseOptions> = {}, seconds = 1) =>
  run(new FakeLlm((_s, turn) => (turn === 1 ? wait(seconds) : pass)), path, { baseUrl: own.url, extraHeaders: extra(own.url), failOn4xx: false, ...options });
/** 외부 서버는 요청을 받았고, 어느 요청에도 값이 없다. */
const clean = (ext: Recorder) => { expect(ext.seen.length).toBeGreaterThan(0); expect(ext.seen.filter((s) => holds(s, TOKEN, HEADERS['X-Tenant-Key']))).toEqual([]); };
const has = (own: Recorder, path: string) => own.of(path).map((s) => s.headers.authorization === HEADERS.Authorization && s.headers['x-tenant-key'] === HEADERS['X-Tenant-Key']);

describe('인증 헤더는 등록한 사이트에만 간다', () => {
  it.each([301, 302, 303, 307, 308])('%i 리다이렉트: 문서, fetch, 이미지, iframe이 외부로 이어져도 보내지 않는다', async (status) => {
    const ext = await serve((_q, res) => html(res, 'ext'));
    const own = await serve((req, res) => {
      if (req.url!.startsWith('/out-')) return void res.writeHead(status, { location: `${ext.url}${req.url}`, 'access-control-allow-origin': '*' }).end();
      if (req.url!.startsWith('/in-')) return void res.writeHead(status, { location: `/landed${req.url}` }).end();
      html(res, `<img src="/out-img"><iframe src="/out-frame"></iframe><script>
        fetch('/out-get').catch(()=>{});fetch('/out-post',{method:'POST',body:'a'}).catch(()=>{});fetch('/in-get');fetch('/in-post',{method:'POST',body:'a'});</script>`);
    });
    await visit(own);
    for (const p of ['/', '/out-img', '/out-frame', '/out-get', '/out-post', '/in-get', '/landed/in-get', '/landed/in-post']) expect([p, has(own, p)]).toEqual([p, [true]]);
    for (const p of ['/out-img', '/out-frame', '/out-get', '/out-post']) expect([p, ext.of(p).length]).toEqual([p, 1]);
    clean(ext);

    await visit(own, '/out-nav');
    expect(has(own, '/out-nav')).toEqual([true]);
    expect(ext.of('/out-nav')).toHaveLength(1);
    // 앱이 시작 주소로 되돌릴 때도 붙는다.
    expect(has(own, '/')).toEqual([true, true]);
    clean(ext);
  });

  it('외부를 거쳐 돌아오면 다시 붙이고, 거쳐 간 외부에는 보내지 않는다', async () => {
    let back = '';
    const ext = await serve((req, res) => void res.writeHead(307, { location: `${back}/back${req.url}`, 'access-control-allow-origin': '*' }).end());
    const own = await serve((req, res) => (req.url!.startsWith('/go') ? void res.writeHead(307, { location: `${ext.url}${req.url}`, 'access-control-allow-origin': '*' }).end() : html(res, req.url === '/' ? '<img src="/go-img">' : 'ok')));
    back = own.url;
    await visit(own);
    await visit(own, '/go-nav');
    expect(has(own, '/back/go-img')).toEqual([true]);
    expect(has(own, '/back/go-nav')).toEqual([true]);
    expect(ext.seen).toHaveLength(2);
    clean(ext);
  });

  it('페이지가 직접 부르는 외부 리소스, 같은 호스트의 다른 포트, 외부 페이지가 불러오는 것에도 보내지 않는다', async () => {
    const ext = await serve((_q, res) => html(res, '<img src="/nested.png">'));
    const own = await serve((_q, res) => html(res, `<script src="${ext.url}/a.js"></script><link rel="stylesheet" href="${ext.url}/a.css"><img src="${ext.url}/a.png"><iframe src="${ext.url}/frame"></iframe>
      <script>fetch('${ext.url}/api',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}).catch(()=>{});fetch('${ext.url}/simple',{mode:'no-cors'})</script>`));
    await visit(own);
    for (const p of ['/a.js', '/a.css', '/a.png', '/frame', '/nested.png', '/api', '/simple']) expect([p, ext.of(p).length > 0]).toEqual([p, true]);
    expect(has(own, '/')).toEqual([true]);
    clean(ext);
  });

  it('외부 iframe이 등록한 사이트로 보내는 요청에는 붙이지 않는다', async () => {
    let target = '';
    const ext = await serve((req, res) => html(res, `<script>fetch('${target}/x-fetch',{mode:'no-cors'});new Image().src='${target}/x-img';navigator.sendBeacon('${target}/x-beacon','a')</script><iframe src="${target}/x-frame"></iframe>
      <iframe srcdoc="<img src='${target}/x-srcdoc'>"></iframe><form id="f" method="post" action="${target}/x-post"><input name="a"></form>${req.url === '/hidden' ? '<meta name="referrer" content="no-referrer">' : ''}<script>setTimeout(()=>f.submit(),500)</script>`, req.url === '/hidden' ? { 'referrer-policy': 'no-referrer' } : {}));
    const own = await serve((req, res) => html(res, req.url === '/' ? `<iframe src="${ext.url}/frame"></iframe>` : req.url === '/two' ? `<iframe src="${ext.url}/hidden"></iframe>` : `<img src="${req.url}-img">`));
    target = own.url;
    await visit(own, '/', {}, 2);
    await visit(own, '/two', {}, 2);
    expect(has(own, '/')).toEqual([true]);
    for (const p of ['/x-fetch', '/x-img', '/x-beacon', '/x-frame', '/x-srcdoc', '/x-post', '/x-frame-img']) {
      expect([p, own.of(p).length]).toEqual([p, 2]);
      expect([p, own.of(p).filter((s) => holds(s, TOKEN))]).toEqual([p, []]);
    }
  });

  it.concurrent.each([false, true])('외부 iframe에서 연 새 창과 최상위 이동에는 붙이지 않는다 (Referer를 숨김: %s)', async (hidden) => {
    let target = '';
    const own = await serve((req, res) => html(res, req.url === '/' ? `<iframe src="${ext.url}/frame"></iframe>` : '도착'));
    const ext = await serve((_q, res) => html(res, `<button onclick="window.open('${target}/x-open')">새 창</button><form method="post" action="${target}/x-post" target="_blank"><button>전송</button></form><a href="${target}/x-top" target="_top">이동</a>`, hidden ? { 'referrer-policy': 'no-referrer' } : {}));
    target = own.url;
    for (const [name, path] of [['새 창', '/x-open'], ['전송', '/x-post'], ['이동', '/x-top']] as const) {
      await run(new FakeLlm((s, t) => (t === 1 ? ['click', { ref: /\[ref=(f\d+e\d+)\]/.exec(s.split('\n').find((l) => l.includes(`"${name}"`)) ?? '')?.[1] }] : t === 2 ? wait(0.5) : pass)), '/', { baseUrl: own.url, extraHeaders: extra(own.url) });
      expect([path, own.of(path).length]).toEqual([path, 1]);
      // 누가 시켰는지 숨긴 최상위 GET 이동은 앱의 이동과 구분할 수 없다. SameSite=Lax 쿠키도 이때 보내진다.
      expect([path, holds(own.of(path)[0]!, TOKEN)]).toEqual([path, hidden && path !== '/x-post']);
    }
    clean(ext);
  });

  it('새 창, 새 탭, 같은 사이트의 iframe과 워커에는 붙고, 공유 워커와 WebSocket에는 붙지 않는다', async () => {
    const js = (res: Parameters<Handler>[1], body: string) => void res.writeHead(200, { 'content-type': 'text/javascript' }).end(body);
    const own = await serve((req, res) => {
      if (req.url === '/w.js') return js(res, "fetch('/from-worker')");
      if (req.url === '/s.js') return js(res, "onconnect=()=>{};fetch('/from-shared')");
      html(res, req.url === '/' ? `<iframe src="/frame"></iframe><iframe srcdoc="<img src='/srcdoc.png'>"></iframe><a target="_blank" href="/tab">탭</a>
        <script>new Worker('/w.js');new SharedWorker('/s.js');new WebSocket('ws://'+location.host+'/socket')</script>` : req.url === '/tab' ? `<img src="/tab.png"><button onclick="window.open('/popup')">창</button>` : 'ok');
    });
    const llm = new FakeLlm((snap, turn) => {
      const ref = (name: string) => /\[ref=(e\d+)\]/.exec(snap.split('\n').find((l) => l.includes(name)) ?? '')?.[1];
      return turn === 1 ? ['click', { ref: ref('link "탭"') }] : turn === 2 ? ['click', { ref: ref('button "창"') }] : pass;
    });
    const r = await run(llm, '/', { baseUrl: own.url, extraHeaders: extra(own.url) });
    expect(r.status).toBe('passed');
    for (const p of ['/', '/frame', '/srcdoc.png', '/w.js', '/s.js', '/from-worker', '/tab', '/tab.png', '/popup']) expect([p, has(own, p)]).toEqual([p, [true]]);
    for (const p of ['/from-shared', '/socket']) { expect([p, own.of(p).length]).toEqual([p, 1]); expect([p, has(own, p)]).toEqual([p, [false]]); }
  });

  it('이동 제한과 함께 쓴다: 외부 이동은 막히고, 막힌 뒤에도 헤더가 붙는다', async () => {
    const ext = await serve((_q, res) => html(res, 'ext'));
    const own = await serve((req, res) => html(res, req.url === '/' ? `<a href="${ext.url}/away">밖으로</a><a href="/next">다음</a>` : '<h1>다음 화면</h1>'));
    const ref = (snap: string, name: string) => /\[ref=(e\d+)\]/.exec(snap.split('\n').find((l) => l.includes(name)) ?? '')?.[1];
    const r = await run(new FakeLlm((snap, turn) => (turn === 1 ? ['click', { ref: ref(snap, '밖으로') }] : turn === 2 ? ['click', { ref: ref(snap, '다음') }] : pass)), '/', { baseUrl: own.url, extraHeaders: extra(own.url) });
    expect(r.steps[1]).toMatchObject({ status: 'error', error: expect.stringContaining('차단') });
    expect(ext.seen).toEqual([]);
    expect(has(own, '/next')).toEqual([true]);
  });

  it('사이트가 보낸 같은 이름의 헤더는 대소문자와 상관없이 하나로 덮어쓴다', async () => {
    const own = await serve((_q, res) => html(res, `<script>fetch('/api',{headers:{'AUTHORIZATION':'Bearer site-own-token','x-other':'1'}})</script>`));
    await visit(own);
    const [api] = own.of('/api');
    expect(api!.headers.authorization).toBe(HEADERS.Authorization);
    expect(api!.headers['x-other']).toBe('1');
  });

  it('OPTIONS 요청에는 붙이지 않는다', async () => {
    const own = await serve((_q, res) => html(res, `<script>fetch('/api',{method:'OPTIONS'}).then(()=>fetch('/api',{method:'PUT'}))</script>`));
    await visit(own);
    expect(own.of('/api').map((s) => [s.method, s.headers.authorization])).toEqual([['OPTIONS', undefined], ['PUT', HEADERS.Authorization]]);
  });

  it('등록한 주소와 스킴이나 포트가 다르면 어디에도 붙이지 않는다', async () => {
    const own = await serve((_q, res) => html(res, 'ok'));
    for (const origin of [own.url.replace('http:', 'https:'), `http://127.0.0.1:${own.port + 1}`, 'http://localhost']) await visit(own, '/', { extraHeaders: extra(origin) }, 0.1);
    expect(own.of('/').map((s) => holds(s, TOKEN))).toEqual([false, false, false]);
  });

  it('응답을 기다리던 요청이 남아 있어도 실행이 끝나면 외부로 이어지지 않는다', async () => {
    const ext = await serve((_q, res) => html(res, 'ext'));
    const own = await serve((req, res) => (req.url === '/late' ? void setTimeout(() => res.writeHead(302, { location: `${ext.url}/late` }).end(), 1500) : html(res, `<script>fetch('/late',{keepalive:true});navigator.sendBeacon('/late','x')</script>`)));
    await visit(own, '/', {}, 0.2);
    await new Promise((r) => setTimeout(r, 2000));
    expect(own.of('/late').length).toBeGreaterThan(0);
    expect(ext.seen.filter((s) => holds(s, TOKEN))).toEqual([]);
  });

  it('브라우저에 준비하지 못하면 헤더 없이 실행하지 않고 막는다', async () => {
    const browser = await launchBrowser({ headless: true });
    await browser.close();
    await expect(HeaderGate.open(browser, extra('http://a.test'))).rejects.toThrow('실행하지 않았습니다');
    expect(chromium.name()).toBe('chromium');
  });
});

describe('헤더가 있어도 나머지 동작은 같다', () => {
  const BIG = 'x'.repeat(3_000_000);
  const site: Handler = (req, res, body) => {
    const url = req.url!;
    if (url === '/login') return void res.writeHead(200, { 'set-cookie': ['a=1; Path=/', 'b=2; Path=/; HttpOnly'], 'content-type': 'application/json' }).end('{}');
    if (url === '/echo') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ length: body.length, cookie: req.headers.cookie }));
    if (url === '/big') return void res.writeHead(200).end(BIG);
    if (url === '/stream') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\n\n'); return void setTimeout(() => res.end('data: 2\n\n'), 400); }
    if (url === '/hang') return;
    if (url === '/drop') return void res.destroy();
    if (url === '/slow') return void setTimeout(() => res.writeHead(200).end('ok'), 700);
    if (url === '/r') return void res.writeHead(302, { location: '/echo' }).end();
    if (url === '/404' || url === '/500') return void res.writeHead(Number(url.slice(1)), { 'content-type': 'application/json' }).end('{"error":"x"}');
    html(res, `<h1 id="h">…</h1><script>(async()=>{const o=[];const t=(p)=>p.catch((e)=>e.name);
      await fetch('/login');
      o.push((await(await fetch('/echo',{method:'POST',body:'본문'})).json()).length);
      const f=new FormData();f.append('file',new File([new Uint8Array(200000)],'a.bin'));f.append('n','1');o.push((await(await fetch('/echo',{method:'POST',body:f})).json()).length>200000);
      o.push((await(await fetch('/r')).json()).cookie);o.push((await(await fetch('/big')).text()).length);
      const at=performance.now();const rd=(await fetch('/stream')).body.getReader();await rd.read();const first=performance.now()-at;while(!(await rd.read()).done);o.push(first<300,performance.now()-at>=350);
      const c=new AbortController();setTimeout(()=>c.abort(),100);o.push(await t(fetch('/hang',{signal:c.signal})));
      o.push(await t(fetch('/drop')));o.push((await fetch('/404')).status,(await fetch('/500')).status);await fetch('/slow');
      h.textContent=o.join('|')})()</script>`);
  };
  it('리다이렉트의 단계마다 서버가 받는 나머지 헤더가 같다', async () => {
    const results = [];
    for (const on of [false, true]) {
      let back = '';
      const cors = (req: Parameters<Handler>[0]) => ({ 'access-control-allow-origin': req.headers.origin ?? '*', 'access-control-allow-credentials': 'true' });
      const ext = await serve((req, res) => (req.url!.startsWith('/back') ? void res.writeHead(307, { location: `${back}/home${req.url}`, ...cors(req) }).end() : html(res, 'ext', cors(req))));
      const own = await serve((req, res) => {
        if (/^\/(out|back)/.test(req.url!)) return void res.writeHead(307, { location: `${ext.url}${req.url}`, ...cors(req) }).end();
        html(res, req.url === '/deep/path?q=1' ? `<img src="/out-img"><img src="/back-img"><iframe src="/out-frame"></iframe><form id="f" method="post" action="/back-form" target="fr"><input name="a" value="1"></form><iframe name="fr"></iframe>
          <script>fetch('/out-get').catch(()=>{});fetch('/out-post',{method:'POST',body:'a=1',credentials:'include'}).catch(()=>{});fetch('/back-post',{method:'POST',body:'b'}).catch(()=>{});f.submit()</script>` : 'ok', { 'set-cookie': 's=1; Path=/', ...cors(req) });
      });
      back = own.url;
      await visit(own, '/deep/path?q=1', on ? {} : { extraHeaders: undefined }, 2);
      const plain = (s: Recorder) => s.seen.map(({ method, url, headers: { authorization: _a, 'x-tenant-key': _t, host: _h, ...h }, body }) =>
        JSON.stringify([url, method, body, Object.entries(h).sort(([a], [b]) => (a < b ? -1 : 1))]).replaceAll(own.url, 'OWN').replaceAll(ext.url, 'EXT')).sort();
      results.push({ own: plain(own), ext: plain(ext) });
      expect(ext.seen.length).toBeGreaterThanOrEqual(7);
      clean(ext);
    }
    expect(results[1]).toEqual(results[0]);
  });

  it('쿠키, 본문, 업로드, 스트리밍, 취소, 오류 판정, API 횟수, 지연 기록', async () => {
    const results = [];
    for (const extraHeaders of [undefined, true]) {
      const own = await serve(site);
      let screen = '';
      const r = await run(new FakeLlm((snap, turn) => { screen = snap; return turn === 1 ? wait(4) : pass; }), '/', { baseUrl: own.url, slowApiMs: 500, ...(extraHeaders ? { extraHeaders: extra(own.url) } : {}) });
      const plain = (text: string) => text.replaceAll(own.url, 'SITE').replace(/\d+\.\d초/, 'N초');
      // 경계 문자열은 요청마다 다르다.
      const sent = own.seen.map((s) => { const { authorization: _a, 'x-tenant-key': _t, host: _h, ...h } = s.headers; return [s.method, s.url, plain(JSON.stringify(Object.entries(h).sort(([a], [b]) => (a < b ? -1 : 1)))).replace(/WebKitFormBoundary\w+/, 'B')]; });
      expect(own.seen.every((s) => (s.headers.authorization !== undefined) === !!extraHeaders)).toBe(true);
      results.push({ status: r.status, verdict: plain(JSON.stringify(r.errorVerdict)), api: r.apiCount, diagnostics: r.diagnostics.map((d) => [d.kind, plain(d.message), d.responseBody, d.stepIndex]), sent, screen: /heading "([^"]+)"/.exec(screen)?.[1] });
    }
    expect(results[0]!.screen).toBe('6|true|a=1; b=2|3000000|true|true|AbortError|TypeError|404|500');
    expect(results[0]).toMatchObject({ status: 'failed' });
    expect(results[1]).toEqual(results[0]);
  }, 60_000);
});

describe('스캔', () => {
  it('같은 사이트에는 붙이고, 외부로 이어진 파비콘과 리소스에는 보내지 않으며, 결과에 값이 없다', async () => {
    const icon = (res: Parameters<Handler>[1]) => void res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.from([1, 2, 3]));
    const ext = await serve((_q, res) => icon(res));
    const own = await serve((req, res) => {
      if (req.headers.authorization !== HEADERS.Authorization) return void res.writeHead(401).end();
      if (req.url === '/icon') return void res.writeHead(302, { location: `${ext.url}/icon` }).end();
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<title>${TOKEN}</title><link rel="icon" href="/icon"><h1>안</h1><button>받은 값은 ${TOKEN}</button><button>${'가'.repeat(30)}${TOKEN}</button><input placeholder="${'나'.repeat(30)}${TOKEN}"><a href="/list?q=1">${TOKEN}</a><a href="/k/${TOKEN}/a">경로</a><script>fetch('/api/${TOKEN}')</script><img src="${ext.url}/p.png">`);
    });
    const progress: unknown[] = [];
    const r = await crawlSite({ url: own.url, maxPages: 4, extraHeaders: extra(own.url), onProgress: (p) => progress.push(p) });
    expect(r.stats.pages).toBeGreaterThanOrEqual(2);
    expect(r.favicon).toMatch(/^data:image\/png/);
    expect(own.seen.every((s) => s.headers.authorization === HEADERS.Authorization)).toBe(true);
    expect(ext.of('/icon').length).toBeGreaterThan(0);
    clean(ext);
    expect(JSON.stringify([r, progress])).not.toContain(TOKEN.slice(0, 8));
  });
  it.each(['data:image/png;base64,AQID', 'file:///icon.png', 'ftp://127.0.0.1/icon.png', 'http://['])('파비콘이 %s로 이어지면 따라가지 않고, 스캔은 계속한다', async (location) => {
    const own = await serve((req, res) => {
      if (req.url === '/icon') return void res.writeHead(302, { location, 'content-type': 'image/png' }).end();
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<title>t</title><link rel="icon" href="/icon"><h1>안</h1>');
    });
    const r = await crawlSite({ url: own.url, maxPages: 1, extraHeaders: extra(own.url) });
    expect([r.stats.pages, r.favicon]).toEqual([1, null]);
  });
  it('헤더가 없으면 화면을 열지 못한다', async () => {
    const own = await serve((req, res) => (req.headers.authorization ? html(res, 'ok') : void res.writeHead(401).end()));
    await expect(crawlSite({ url: own.url })).rejects.toThrow('사이트를 열지 못했습니다');
  });
});
