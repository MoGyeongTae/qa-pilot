import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportPlaywright, type CachedStep, type PlaywrightCase, type PlaywrightSession } from '../src/index.js';
import { holds, html, recorder, type Recorder } from './auth-headers-helpers.js';
import { workspace, type SpecResult } from './playwright-harness.js';

/** 세션과 인증 헤더를 쓰는 코드를 실제로 실행해, 서버가 받은 요청으로 확인한다. 값은 모두 가짜다. */
const TOKEN = 'tok-3f9a7c51e2d84b06';
const BEARER = `Bearer ${TOKEN}`;
const LOGIN = 'cookie-7b1f0c22';
const ws = workspace(2);
const secret = mkdtempSync(join(tmpdir(), 'qa-pilot-state-'));
let own: Recorder;
let ext: Recorder;
let results: SpecResult[] = [];
let raw = '';

const STATUSES = [301, 302, 303, 307, 308];
const KINDS = ['img', 'frame', 'get', 'post'];
const go = (relativePath: string): CachedStep => ({ action: 'goto', intent: '열기', relativePath });
const wait: CachedStep = { action: 'wait', intent: '기다리기', value: '1' };
const see = (value: string): CachedStep => ({ action: 'assert_text_visible', intent: '확인', value });
const link = (name: string): CachedStep => ({ action: 'click', intent: name, locator: { by: 'role', value: 'link', name } });
const HEADERS_ONLY: PlaywrightSession = { id: 'h', name: '토큰', login: false, headerNames: ['Authorization'] };
const BOTH: PlaywrightSession = { id: 'b', name: '관리자', login: true, headerNames: ['X-Tenant-Key'] };
const item = (code: string, session: PlaywrightSession | null, ...steps: CachedStep[]): PlaywrightCase => ({ suite: '세션', code, title: code, viewport: 'pc', steps, expectedErrors: [], session });

const build = (cases: PlaywrightCase[]) => exportPlaywright({ siteName: '사이트', envName: 'Local', baseUrl: own.url, at: 0, fileName: 'a.spec.ts', timeoutMs: 60_000, policy: { failOn4xx: false }, cases }, { headerValues: [BEARER, 'tenant-9f2c7a11'], apiKeys: [] }).code!;
const named = (code: string, name: string) => new RegExp(`QA_${name}\\w+`).exec(code)![0];
const result = (code: string) => results.find((r) => r.title.startsWith(`[${code} `))!;

beforeAll(async () => {
  ext = await recorder((req, res) => (req.url!.startsWith('/back') ? void res.writeHead(307, { location: `${own.url}/home${req.url}`, 'access-control-allow-origin': '*' }).end() : html(res, `<p>바깥</p><script>fetch('${own.url}/from-ext',{mode:'no-cors'});new Image().src='${own.url}/from-ext-img'</script>`)));
  own = await recorder((req, res) => {
    const path = req.url!;
    const cors = { 'access-control-allow-origin': '*' };
    const status = Number(/^\/out-(\d+)/.exec(path)?.[1]);
    if (status) return void res.writeHead(status, { location: `${ext.url}${path}`, ...cors }).end();
    if (path.startsWith('/back')) return void res.writeHead(307, { location: `${ext.url}${path}`, ...cors }).end();
    if (path === '/in') return void res.writeHead(302, { location: '/landed' }).end();
    if (path === '/echo') return void res.writeHead(500, { 'content-type': 'text/html; charset=utf-8' }).end(`<script>throw new Error('거절: ${String(req.headers.authorization).replace('Bearer ', '')}')</script>`);
    if (path === '/who') return html(res, `<p>쿠키 ${req.headers.cookie ?? '없음'} / 헤더 ${req.headers.authorization || req.headers['x-tenant-key'] ? '있음' : '없음'}</p>`);
    if (path !== '/all') return html(res, '<p>화면</p><a href="/popup" target="_blank">새 탭</a>');
    html(res, `<p>화면</p><img src="${ext.url}/direct.png"><iframe src="${ext.url}/frame"></iframe><img src="/back-img">` + STATUSES.map((s) => `<img src="/out-${s}-img"><iframe src="/out-${s}-frame"></iframe>
      <script>fetch('/out-${s}-get').catch(()=>{});fetch('/out-${s}-post',{method:'POST',body:'a'}).catch(()=>{})</script>`).join('') + `<script>fetch('/in');fetch('/preflight',{method:'OPTIONS'})</script>`);
  });
  const state = join(secret, 'state.json');
  writeFileSync(state, JSON.stringify({ cookies: [{ name: 'auth', value: LOGIN, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] }));
  const code = build([
    item('ALL', HEADERS_ONLY, go('/all'), wait, see('화면')),
    ...STATUSES.map((s) => item(`NAV${s}`, HEADERS_ONLY, go(`/out-${s}-nav`), see('화면'))),
    item('POPUP', HEADERS_ONLY, go('/'), link('새 탭'), { action: 'assert_url', intent: '주소', relativePath: '/popup' }),
    item('ECHO', HEADERS_ONLY, go('/echo'), { action: 'assert_url', intent: '주소', relativePath: '/echo' }),
    item('BOTH', BOTH, go('/who'), see(`쿠키 auth=${LOGIN} / 헤더 있음`)),
    item('GUEST', null, go('/who'), see('쿠키 없음 / 헤더 없음')),
  ]);
  const missing = build([item('NOENV', { ...BOTH, id: 'x', name: '운영자' }, go('/never'), see('화면')), item('GUEST2', null, go('/who'), see('쿠키 없음 / 헤더 없음'))]);
  const env = { [named(code, 'HEADER_AUTHORIZATION')]: BEARER, [named(code, 'HEADER_X_TENANT')]: 'tenant-9f2c7a11', [named(code, 'STORAGE_STATE')]: state };
  ws.write('session.spec.ts', code);
  ws.write('missing.spec.ts', missing);
  // 다른 주소로 돌리면 그 주소를 등록한 사이트로 본다.
  ws.write('base.spec.ts', build([item('BASE', null, go('/'), see('화면'))]).replaceAll(own.url, 'http://127.0.0.1:9'));
  const [types, main, moved] = await Promise.all([ws.typecheck(), ws.test(['session', 'missing'], env), ws.test(['base'], { BASE_URL: own.url })]);
  if (types) throw new Error(types);
  results = [...main.results, ...moved.results];
  raw = main.raw;
}, 180_000);
afterAll(async () => {
  await Promise.all([own?.close(), ext?.close()]);
  ws.close();
  rmSync(secret, { recursive: true, force: true });
});

describe('인증 헤더를 붙이는 헬퍼', () => {
  const has = (path: string) => own.of(path).map((s) => s.headers.authorization === BEARER);
  it('301·302·303·307·308로 외부에 이어지는 문서, 이미지, iframe, fetch 어디에도 보내지 않는다', () => {
    expect(result('ALL').status, result('ALL').error).toBe('passed');
    for (const s of STATUSES) for (const kind of [...KINDS, 'nav']) {
      const path = `/out-${s}-${kind}`;
      expect([path, has(path)]).toEqual([path, [true]]);
      expect([path, ext.of(path).length]).toEqual([path, 1]);
    }
    expect(ext.seen.length).toBeGreaterThanOrEqual(STATUSES.length * 5 + 3);
    expect(ext.seen.filter((s) => holds(s, TOKEN, 'tenant-9f2c7a11', LOGIN))).toEqual([]);
  });
  it('등록한 사이트에는 리다이렉트 뒤와 새 탭에도 붙이고, 외부 화면이 보낸 요청에는 붙이지 않는다', () => {
    for (const path of ['/all', '/in', '/landed', '/back-img', '/home/back-img', '/popup']) expect([path, has(path)]).toEqual([path, [true]]);
    for (const path of ['/from-ext', '/from-ext-img']) { expect(own.of(path).length).toBeGreaterThan(0); expect([path, has(path).includes(true)]).toEqual([path, false]); }
    expect(own.of('/preflight').map((s) => s.headers.authorization)).toEqual([undefined]);
  });
  it('외부로 나간 화면은 실패다', () => {
    for (const s of STATUSES) expect(result(`NAV${s}`)).toMatchObject({ status: 'failed', error: expect.stringContaining('등록한 사이트 밖으로 이동했습니다') });
  });
  it('사이트가 오류 문구에 돌려보낸 값을 결과에 남기지 않는다', () => {
    expect(result('ECHO')).toMatchObject({ status: 'failed', error: expect.stringContaining('거절: ••••••') });
    expect(raw).not.toContain(TOKEN);
  });
  it('같은 확인으로 route.continue는 새는 것이 드러난다', async () => {
    const before = ext.seen.length;
    ws.write('leak.spec.ts', `import { test } from "@playwright/test";
      test("새는 방법", async ({ page }) => { await page.route("**/*", (r) => r.continue({ headers: { ...r.request().headers(), authorization: "${BEARER}" } })); await page.goto("${own.url}/out-302-nav"); });`);
    expect((await ws.test(['leak'])).results[0]!.status).toBe('passed');
    expect(ext.seen.slice(before).some((s) => holds(s, TOKEN))).toBe(true);
  });
});

describe('세션', () => {
  it('로그인 상태와 헤더를 환경 변수에서 읽고, 비로그인 케이스는 설정 파일의 로그인 상태도 쓰지 않는다', () => {
    for (const code of ['BOTH', 'GUEST', 'POPUP']) expect(result(code).status, result(code).error).toBe('passed');
  });
  it('환경 변수가 없으면 사이트를 열지 않고 필요한 이름을 알리며 실패하고, 비로그인 케이스는 실행한다', () => {
    const { status, error } = result('NOENV');
    expect(status).toBe('failed');
    expect(error).toMatch(/'운영자' 세션으로 실행하려면 환경 변수가 필요합니다: QA_STORAGE_STATE_\w+, QA_HEADER_X_TENANT_KEY_\w+/);
    expect(own.of('/never')).toEqual([]);
    expect(result('GUEST2').status).toBe('passed');
  });
  it('BASE_URL을 바꿔 실행한다', () => expect(result('BASE').status, result('BASE').error).toBe('passed'));
});
