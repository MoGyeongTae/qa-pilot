import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterAll, beforeAll } from 'vitest';
import { CACHE_VERSION, runCase, specHash, type CachedStep, type CaseRunResult, type ChaosConfig, type RunCaseOptions } from '../src/index.js';
import { html, recorder, type Recorder } from './auth-headers-helpers.js';
import { banned } from './cache-helpers.js';
import { dir } from './helpers.js';
import { join } from 'node:path';

/** 등록 사이트(own)와 외부 사이트(ext). 둘 다 이 컴퓨터에서만 연다. */
export const sites = {} as { own: Recorder; ext: Recorder };
/** 테스트가 정하는 화면과 API. 처리했으면 true를 돌려준다. */
export const app: { html: string; api: (req: IncomingMessage, res: ServerResponse, body: string) => boolean | void } = { html: '', api: () => false };
export const json = (res: ServerResponse, value: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(value)); };
beforeAll(async () => {
  sites.ext = await recorder((req, res) => (req.url!.startsWith('/page') ? html(res, '외부 화면') : json(res, ['외부'])));
  sites.own = await recorder((req, res, body) => {
    if (app.api(req, res, body)) return;
    if (req.url!.startsWith('/api/')) return json(res, ['커피']);
    html(res, app.html);
  });
});
afterAll(async () => { await sites.own.close(); await sites.ext.close(); });
export const show = (page: string, api: typeof app.api = () => false) => { app.html = page; app.api = api; sites.own.seen.length = 0; sites.ext.seen.length = 0; };

const testCase = { code: 'TC-01', title: '공격', steps: '', expected: '', path: '/' };
export const goto: CachedStep = { action: 'goto', intent: '열기', relativePath: '/' };
export const click = (name: string, role = 'button'): CachedStep => ({ action: 'click', intent: `${name} 누르기`, locator: { by: 'role', value: role, name } });
export const see = (value: string): CachedStep => ({ action: 'assert_text_visible', intent: `${value} 확인`, value });
export const base = (): RunCaseOptions => ({ baseUrl: sites.own.url, testCase, production: false, artifactsDir: join(dir, Math.random().toString(36).slice(2)) });
/** 저장된 스텝으로 공격한다. LLM을 부르면 실패한다. */
export async function strike(chaos: ChaosConfig, steps: CachedStep[], extra: Partial<RunCaseOptions> = {}): Promise<CaseRunResult & { chaos: NonNullable<CaseRunResult['chaos']> }> {
  const r = await runCase({ ...base(), provider: banned(), cache: { version: CACHE_VERSION, specHash: specHash(testCase), steps: [goto, ...steps] }, chaos, ...extra });
  return { ...r, chaos: r.chaos! };
}
export const kinds = (r: CaseRunResult) => [...new Set(r.chaos!.findings.map((f) => f.kind))];
/** 목록을 불러오는 화면. fail은 응답이 실패했을 때, before는 부르기 전에 하는 일 */
export const list = (fail: string, before = '') => `<div id="root"><h1>목록</h1><div id="out"></div></div><script>${before};
  fetch('/api/items').then(async (r) => { if (!r.ok) { ${fail}; return; } out.textContent = '상품 ' + (await r.json())[0]; });</script>`;
/** 누르면 잠그고 저장하는 버튼. after는 응답(r)을 받은 뒤에 하는 일이다. */
export const save = (after: string, busy = '저장 중...', idle = '저장') => `<h1>문서</h1><button id="b">${idle}</button><p id="out"></p><script>
  const free = () => { b.disabled = false; b.textContent = '${idle}'; };
  b.onclick = async () => { b.disabled = true; b.textContent = '${busy}'; let r = await fetch('/api/save', { method: 'POST', body: '1' }); ${after} };</script>`;
