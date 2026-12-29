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
const server = createServer((req, res) => {
  web.hits.push(req.url!);
  const path = req.url!.replace(/^\/app(?=\/)/, '');
  if (path === '/boom') { res.writeHead(500); return res.end('x'); }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><meta charset="utf-8"><title>t</title>${web.html(path)}`);
});
beforeAll(async () => { await new Promise<void>((r) => server.listen(0, '127.0.0.1', r)); web.base = `http://127.0.0.1:${(server.address() as { port: number }).port}`; });
afterAll(() => { server.closeAllConnections(); server.close(); });
export const at = (llm: LlmProvider, extra: Partial<RunCaseOptions> = {}) => run(llm, '/', { baseUrl: web.base, ...extra });
export const replay = (r: CaseRunResult, extra: Partial<RunCaseOptions> = {}) => at(banned(), { cache: r.cache!, ...extra });
