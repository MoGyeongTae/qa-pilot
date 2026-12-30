import { createServer } from 'node:http';
import { afterAll, beforeAll } from 'vitest';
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
const server = createServer((req, res) => {
  web.hits.push(req.url!);
  const path = req.url!.replace(/^\/app(?=\/)/, '');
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
beforeAll(async () => { await new Promise<void>((r) => server.listen(0, '127.0.0.1', r)); web.base = `http://127.0.0.1:${(server.address() as { port: number }).port}`; });
afterAll(() => { server.closeAllConnections(); server.close(); });
export const at = (llm: LlmProvider, extra: Partial<RunCaseOptions> = {}) => run(llm, '/', { baseUrl: web.base, ...extra });
export const replay = (r: CaseRunResult, extra: Partial<RunCaseOptions> = {}) => at(banned(), { cache: r.cache!, ...extra });
