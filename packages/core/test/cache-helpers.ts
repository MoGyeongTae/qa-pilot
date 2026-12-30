import { createServer } from 'node:http';
import { afterAll, beforeAll } from 'vitest';
import { listen } from '../../../fixtures/listen.mjs';
import type { CaseRunResult, LlmProvider, RunCaseOptions } from '../src/index.js';
import { run, type Move } from './helpers.js';

/** 부르면 던진다. 캐시 실행이 LLM을 전혀 쓰지 않는지 확인한다. */
export const banned = () => {
  const p = { calls: 0, kind: 'openai' as const, model: 'banned', complete: async () => { p.calls++; throw new Error('LLM을 호출하면 안 된다'); } };
  return p satisfies LlmProvider;
};
export const passWith = (...assertions: { type: string; value: string }[]): Move => ['finish', { verdict: 'pass', summary: '확인함', assertions }];
export const text = (value: string) => ({ type: 'text_visible', value });

/** 테스트가 화면을 바꿀 수 있는 사이트. 하위 경로(/app)에도 올라가 있다. */
export const web = { base: '', hits: [] as string[], html: (_path: string): string => '' };
/** 서버에 데이터가 쌓이는 목록. 추가 기능의 고장과 느린 목록 응답을 흉내 낸다. */
export const store = { items: [] as string[], add: 'ok' as 'ok' | 'noop' | '400', delay: 0 };
export const listPage = `<button id="add">추가</button><ul id="list"></ul><script>
  const load = () => fetch('/api/items').then((r) => r.json()).then((a) => { list.innerHTML = a.map((t) => '<li>' + t + ' <button onclick="del()">삭제</button></li>').join(''); });
  const del = () => fetch('/api/del').then(load);
  add.onclick = () => fetch('/api/add').then(load); load();</script>`;
/** 테스트가 open()할 때까지 응답을 붙잡아 두는 주소. fetch와 EventSource로 쓸 수 있다. reached는 요청이 들어오면 끝난다. */
export function gate() {
  let open!: () => void;
  let reach!: () => void;
  const opened = new Promise<void>((r) => { open = r; });
  const reached = new Promise<void>((r) => { reach = r; });
  const url = `/gate/${gates.push({ opened, reach }) - 1}`;
  return { url, open, reached };
}
const gates: { opened: Promise<void>; reach: () => void }[] = [];
/** 테스트가 정한 순간에 화면에서 js를 실행한다. fire()는 화면이 바뀐 뒤에 끝난다. EventSource는 실행기가 기다리는 API로 세지 않는다. */
export function signal(js: string) {
  const [go, done] = [gate(), gate()];
  done.open();
  return {
    script: `<script>{ const es = new EventSource('${go.url}'); es.onmessage = () => { es.close(); ${js}; new EventSource('${done.url}').onmessage = (e) => e.target.close(); }; }</script>`,
    fire: () => { go.open(); return done.reached; },
  };
}
const server = createServer((req, res) => {
  web.hits.push(req.url!);
  const path = req.url!.replace(/^\/app(?=\/)/, '');
  const g = gates[Number(/^\/gate\/(\d+)$/.exec(path)?.[1])];
  if (g) {
    g.reach();
    return void g.opened.then(() => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end('data: ok\n\n'); });
  }
  if (path === '/boom') { res.writeHead(500); return res.end('x'); }
  if (path === '/drop') return void req.socket.destroy();
  if (path === '/api/items') return void setTimeout(() => res.end(JSON.stringify(store.items)), store.delay);
  if (path === '/api/del') { store.items = []; return res.end(); }
  if (path === '/api/add') {
    if (store.add === 'ok') store.items.push('커피 4,500원');
    res.writeHead(store.add === '400' ? 400 : 200);
    return res.end();
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><meta charset="utf-8"><title>t</title>${web.html(path)}`);
});
beforeAll(async () => { web.base = `http://127.0.0.1:${await listen(server)}`; });
afterAll(() => { server.closeAllConnections(); server.close(); });
export const at = (llm: LlmProvider, extra: Partial<RunCaseOptions> = {}) => run(llm, '/', { baseUrl: web.base, ...extra });
export const replay = (r: CaseRunResult, extra: Partial<RunCaseOptions> = {}) => at(banned(), { cache: r.cache!, ...extra });
