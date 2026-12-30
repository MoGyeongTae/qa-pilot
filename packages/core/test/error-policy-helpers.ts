import { createServer } from 'node:http';
import { afterAll, beforeAll } from 'vitest';
import { listen } from '../../../fixtures/listen.mjs';
import { specHash, type CachedStep, type CaseCache, type ExpectedErrorRule, type LlmProvider, type RunCaseOptions } from '../src/index.js';
import { at, banned, passWith, text } from './cache-helpers.js';
import { FakeLlm, refOf, type Move } from './helpers.js';
import { cacheOf as cacheAt, click, pick, see, testCase as sample } from './heal-helpers.js';

/** 테스트마다 다른 화면을 올리는 사이트와, 외부로 취급되는 다른 포트의 사이트. /s/<코드>/…와 ?status=<코드>는 그 코드로 답한다. */
const pages: string[] = [];
let base = '';
export let outside = '';
const server = createServer((req, res) => {
  const code = Number(/^\/s\/(\d{3})/.exec(req.url!)?.[1]);
  const late = /[?&]late=(\d+)/.exec(req.url!)?.[1];
  if (code || req.url!.startsWith('/favicon.ico')) return void setTimeout(() => { res.writeHead(code || 404, { 'access-control-allow-origin': '*' }); res.end('{}'); }, Number(late ?? 0));
  const asked = /[?&]status=(\d{3})/.exec(req.url!)?.[1];
  if (asked) { res.writeHead(Number(asked)); return void res.end('{}'); }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><meta charset="utf-8"><title>t</title>${pages[Number(/^\/p(\d+)/.exec(req.url!)?.[1])] ?? ''}`);
});
const other = createServer((req, res) => { res.writeHead(403, req.url === '/nocors' ? {} : { 'access-control-allow-origin': '*' }); res.end('{}'); });
beforeAll(async () => { base = `http://127.0.0.1:${await listen(server)}`; outside = `http://127.0.0.1:${await listen(other)}`; });
afterAll(() => { for (const s of [server, other]) { s.closeAllConnections(); s.close(); } });

export const mount = (html: string) => `${base}/p${pages.push(html) - 1}/`;
/** AI 실행은 시작 경로가 /이면 호스트의 첫 화면을 열므로 비워서 mount한 화면을 연다. */
export const testCase = { ...sample, path: '' };
export const cacheOf = (...steps: CachedStep[]): CaseCache => ({ ...cacheAt(...steps), specHash: specHash(testCase) });
export const cache = cacheOf(click('저장'), see('저장 완료'));
/** 누르면 js를 실행하고 화면은 언제나 기대대로 바뀐다. */
export const page = (js: string, name = '저장') => `<button onclick="${js};r.textContent='저장 완료'">${name}</button><p id="r"></p>`;
export const get = (path: string) => `fetch('${path}').catch(()=>{})`;
export const ai = () => new FakeLlm((s, t): Move => (t === 1 ? ['click', { ref: refOf(s, 'button "') }] : passWith(text('저장 완료'))));
export type Extra = Partial<RunCaseOptions>;
export const byAi = (html: string, extra: Extra = {}) => at(ai(), { testCase, baseUrl: mount(html), ...extra });
export const byCache = (html: string, extra: Extra = {}, c: CaseCache = cache) => at(banned(), { testCase, cache: c, baseUrl: mount(html), ...extra });
export const byHeal = (html: string, extra: Extra = {}, llm: LlmProvider = pick('보관하기')) => at(llm, { testCase, cache, selfHealingEnabled: true, baseUrl: mount(html), ...extra });
export const deny: ExpectedErrorRule = { kind: 'http', status: 403, pattern: '/s/403/admin' };
export const must = { ...deny, required: true };
