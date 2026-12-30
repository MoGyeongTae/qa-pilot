import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listen } from '../../../fixtures/listen.mjs';
import { MAX_DIAGNOSTICS } from '../src/index.js';
import { FakeLlm, pass, run } from './helpers.js';

/** 화면이 보낸 요청이 모두 끝나면 '끝'을 보여 준다. */
let script = '';
const open = (handler: Parameters<typeof createServer>[1]) => { const s = createServer(handler!); return listen(s).then((port) => ({ s, url: `http://127.0.0.1:${port}` })); };
let main: { s: Server; url: string };
let other: { s: Server; url: string };
const servers: Server[] = [];
beforeAll(async () => {
  other = await open((_req, res) => { res.writeHead(200, { 'access-control-allow-origin': '*' }); res.end('{}'); });
  main = await open((req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(`<!doctype html><title>t</title><h1>세는 중</h1><script type="module">${script}\ndocument.querySelector('h1').textContent = '끝';</script>`); }
    if (req.url === '/hop1') { res.writeHead(302, { location: '/hop2' }); return res.end(); }
    if (req.url === '/hop2') { res.writeHead(302, { location: '/ok' }); return res.end(); }
    res.writeHead(req.url!.startsWith('/missing') ? 404 : 200); res.end('{}');
  });
  servers.push(main.s, other.s);
});
afterAll(() => Promise.all(servers.map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r); }))));

const count = async (js: string) => {
  script = js;
  const r = await run(new FakeLlm((s) => (s.includes('끝') ? pass : ['wait', { seconds: 0.2 }])), '/', { baseUrl: main.url, maxSteps: 50, failOn4xx: false });
  expect(r.status).toBe('passed');
  return r;
};

describe('실제 브라우저에서 API 횟수 세기', () => {
  it('등록 사이트의 fetch와 xhr만 센다', async () => {
    const r = await count(`
      await fetch('/ok'); await fetch('/ok', { method: 'POST', body: '{}' }); await fetch('/missing');
      await new Promise((done) => { const x = new XMLHttpRequest(); x.open('GET', '/ok'); x.onloadend = done; x.send(); });
      await fetch('${other.url}/third-party');
      await new Promise((done) => { const i = new Image(); i.onload = i.onerror = done; i.src = '/image.png'; });`);
    expect(r.apiCount).toBe(4);
  });
  it('리다이렉트는 한 번으로 세고, API가 없으면 0이다', async () => {
    expect((await count(`await fetch('/hop1');`)).apiCount).toBe(1);
    expect((await count('')).apiCount).toBe(0);
  });
  it('진단 개수 제한과 무관하게 센다', async () => {
    const r = await count(`for (let i = 0; i < 5; i++) await Promise.all(Array.from({ length: 50 }, (_, n) => fetch('/missing/' + (i * 50 + n))));`);
    expect(r.diagnostics).toHaveLength(MAX_DIAGNOSTICS);
    expect(r.apiCount).toBe(250);
  });
  it('브라우저를 열기 전에 끝난 실행은 0회가 아니라 기록이 없다', async () => {
    const r = await run(new FakeLlm(() => pass), '/', { baseUrl: main.url, signal: AbortSignal.abort() });
    expect(r.status).toBe('cancelled');
    expect(r.apiCount).toBeUndefined();
  });
});
