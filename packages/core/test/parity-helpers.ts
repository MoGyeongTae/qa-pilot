import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listen } from '../../../fixtures/listen.mjs';
import { exportPlaywright, launchBrowser, parseCaseCache, runCase, specHash, type CachedLocator, type CachedStep, type CaseRunResult, type ErrorPolicy, type ExpectedErrorRule, type ViewportKind } from '../src/index.js';
import { banned } from './cache-helpers.js';
import { workspace, type SpecResult } from './playwright-harness.js';

/**
 * 내보낸 코드의 헬퍼는 앱의 규칙을 옮겨 적은 것이라 한쪽만 고치면 어긋난다.
 * 같은 화면과 스텝을 앱의 캐시 실행과 `playwright test`로 모두 돌려, 통과와 실패는 물론 실패한 이유까지 같은지 비교한다.
 */
export interface Scenario {
  name: string;
  html: string;
  steps: CachedStep[];
  /** 앱의 요약과 내보낸 코드의 오류에 각각 들어 있어야 하는 이유. 없으면 통과해야 한다. */
  fails?: [app: RegExp, spec: RegExp];
  rules?: ExpectedErrorRule[];
  policy?: Partial<ErrorPolicy>;
  viewport?: ViewportKind;
  /** Base URL의 뒷부분. 기본은 `/pN/`이다. */
  base?: (home: string, port: number) => string;
}

export const go = (relativePath = '/', host = false): CachedStep => ({ action: 'goto', intent: '열기', relativePath, ...(host ? { relativeTo: 'host' } : {}) });
export const on = (action: CachedStep['action'], locator: CachedLocator, value?: string): CachedStep => ({ action, intent: action, locator, ...(value === undefined ? {} : { value }) });
export const role = (value: string, name?: string, extra: Partial<CachedLocator> = {}): CachedLocator => ({ by: 'role', value, ...(name === undefined ? {} : { name }), ...extra });
export const click = (name: string, extra: Partial<CachedLocator> = {}) => on('click', role('button', name, extra));
export const act = (action: CachedStep['action'], value?: string, extra: Partial<CachedStep> = {}): CachedStep => ({ action, intent: action, ...(value === undefined ? {} : { value }), ...extra });
export const see = (value: string) => act('assert_text_visible', value);
export const gone = (value: string) => act('assert_text_hidden', value);
export const shown = (l: CachedLocator) => on('assert_visible', l);
export const url = (relativePath: string, host = false) => ({ ...go(relativePath, host), action: 'assert_url' as const });
export const save = [go(), click('저장'), see('저장 완료')];
/** 누르면 js를 실행하고, 화면은 언제나 기대대로 바뀐다. */
export const button = (js: string, name = '저장') => `<button onclick="${js};r.textContent='저장 완료'">${name}</button><p id="r"></p>`;
export const get = (path: string) => `fetch('${path}').catch(()=>{})`;
export const srcdoc = (html: string, attrs = '') => `<iframe ${attrs} srcdoc="${html.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"></iframe>`;
export const POPUP = "window.open('sub/tab','_blank')";

export const TEXT: [RegExp, RegExp] = [/문구가 화면에 보이지 않습니다/, /보여야 할 문구/];
export const MISS: [RegExp, RegExp] = [/요소를 찾지 못했습니다/, /보이는 요소의 수[\s\S]*Received:\s*0/];
export const MANY: [RegExp, RegExp] = [/요소를 하나로 특정할 수 없습니다/, /보이는 요소의 수[\s\S]*Expected:/];
export const ALREADY: [RegExp, RegExp] = [/이미 모두 충족되어/, /조작하기 전부터 결과가 모두 참/];
export const errors = (what: RegExp): [RegExp, RegExp] => [new RegExp(`확정 에러 \\d+건.*${what.source}`), new RegExp(`예상하지 않은 오류 \\d+건.*${what.source}`)];
export const REQUIRED: [RegExp, RegExp] = [/필수 예상 오류 미발생/, /꼭 나야 하는 오류가 나지 않았습니다/];
export const LEFT: [RegExp, RegExp] = [/사이트 밖/, /사이트 밖/];

export const list = (n: number) => Array.from({ length: n }, (_, i) => `<button onclick="r.textContent='${i}번 삭제됨'">삭제</button>`).join('') + '<p id="r"></p>';
export const rows = '<ul><li>사과 <button onclick="r.textContent=\'사과 지움\'">삭제</button></li><li>배 <button onclick="r.textContent=\'배 지움\'">삭제</button></li></ul><p id="r"></p>';

/** 파일마다 부른다. 시간을 줄이려고 시나리오를 나누어 동시에 돌린다. */
export function compare(SCENARIOS: Scenario[]): void {
  const out = createServer((req, res) => { res.writeHead(Number(/\d{3}/.exec(req.url!)?.[0] ?? 200), { 'content-type': 'text/html; charset=utf-8', 'access-control-allow-origin': '*' }); res.end('바깥'); });
  let outside = '';
  const server = createServer((req, res) => {
    const path = req.url!;
    const status = Number(/^\/s\/(\d{3})/.exec(path)?.[1] ?? 200);
    if (path.startsWith('/drop')) return void req.socket.destroy();
    if (path === '/away') return void res.writeHead(302, { location: `${outside}/x` }).end();
    if (path.startsWith('/favicon.ico')) return void res.writeHead(404).end();
    const page = SCENARIOS[Number(/^\/p(\d+)\//.exec(path)?.[1])];
    const sub = /\/sub\/(\w+)/.exec(path)?.[1];
    const body = page && !sub ? page.html.replaceAll('OUT', outside) : `<p>화면 ${sub ?? status}</p><button onclick="r.textContent='안쪽 눌림'">안쪽</button><button onclick="window.close()">닫기</button><p id="r"></p>`;
    setTimeout(() => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><meta charset="utf-8">${body.includes('rel="icon"') ? '' : '<link rel="icon" href="data:,">'}<title>t</title>${body}`);
    }, Number(/late=(\d+)/.exec(path)?.[1] ?? 0));
  });

  const ws = workspace(3);
  let browser: Browser;
  const shots = mkdtempSync(join(tmpdir(), 'qa-pilot-parity-'));
  const inApp: CaseRunResult[] = [];
  let exported: SpecResult[] = [];
  let types = '';

  beforeAll(async () => {
    outside = `http://127.0.0.1:${await listen(out)}`;
    const port = await listen(server);
    const testCase = { code: 'TC-01', title: '비교', steps: '', expected: '', path: '' };
    const jobs = SCENARIOS.map((s, i) => {
      const home = `http://127.0.0.1:${port}/p${i}/`;
      const cache = parseCaseCache({ version: 1, specHash: specHash(testCase), steps: s.steps });
      if (!cache) throw new Error(`쓸 수 없는 캐시: ${s.name}`);
      return { s, i, cache, baseUrl: s.base?.(home, port) ?? home };
    });
    for (const { s, i, cache, baseUrl } of jobs) {
      const { code, excluded } = exportPlaywright({
        siteName: '비교', envName: 'Local', baseUrl, at: 0, fileName: `s${i}.spec.ts`, timeoutMs: 60_000, ...(s.policy ? { policy: s.policy } : {}),
        cases: [{ suite: '비교', code: 'TC-01', title: s.name, viewport: s.viewport ?? 'pc', steps: cache.steps, expectedErrors: s.rules ?? [], session: null }],
      }, { headerValues: [], apiKeys: [] });
      if (!code) throw new Error(`${s.name}: ${excluded[0]?.reason}`);
      ws.write(`s${i}.spec.ts`, code);
    }
    browser = await launchBrowser({ headless: true });
    const queue = [...jobs];
    const app = async () => {
      for (let j = queue.shift(); j; j = queue.shift()) {
        const { s, i, cache, baseUrl } = j;
        inApp[i] = await runCase({ provider: banned(), browser, testCase, cache, baseUrl, viewport: s.viewport ?? 'pc', artifactsDir: join(shots, String(i)), timeoutMs: 60_000, ...(s.rules ? { expectedErrors: s.rules } : {}), ...s.policy });
      }
    };
    [types, exported] = await Promise.all([ws.typecheck(), ws.test().then((r) => r.results), ...Array.from({ length: 3 }, app)]);
  }, 400_000);
  afterAll(async () => {
    await browser?.close();
    for (const s of [server, out]) { s.closeAllConnections(); s.close(); }
    ws.close();
    rmSync(shots, { recursive: true, force: true });
  });

  describe('앱의 캐시 실행과 내보낸 코드의 판정이 같다', () => {
    it('모든 조합의 코드에 타입 오류와 쓰지 않는 헬퍼가 없다', () => expect(types).toBe(''));
    it('시나리오마다 한 번씩 실행했다', () => expect(exported).toHaveLength(SCENARIOS.length));
    it.each(SCENARIOS.map((s, i) => [s.name, s, i] as const))('%s', (_name, s, i) => {
      const app = inApp[i]!;
      const spec = exported.find((r) => r.file === `s${i}.spec.ts`)!;
      expect({ app: app.status === 'passed', spec: spec.status }, `${app.summary}\n${spec.error}`).toEqual({ app: !s.fails, spec: s.fails ? 'failed' : 'passed' });
      if (!s.fails) return;
      expect(app.summary).toMatch(s.fails[0]);
      expect(spec.error).toMatch(s.fails[1]);
    });
  });
}
