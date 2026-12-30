// 인증 헤더를 실제 Electron 앱으로 확인한다. 유출은 서버가 실제로 받은 요청 헤더로 본다.
// [실행] v6 DB → 비로그인은 401 → 헤더만 등록한 프로필로 200 통과(AI, 캐시), 외부 서버에는 0건 → 화면·IPC·이벤트·AI 요청에 값 없음 → 로그인만 삭제
//        → 손상·만료 차단 → 재스캔 → 주소 변경 때 파기 → 전체 삭제 → 데이터 폴더와 로그에 평문 없음.
// [키보드] 버튼이 사라진 뒤에도 Esc가 맨 위의 창 하나만 닫는지, 옮긴 포커스를 뺏지 않는지 본다.
// [화면] 이름이 64자인 헤더 10개를 최소 창에서 본다. QA_PILOT_SHOT_DIR을 지정하면 6종 테마로 캡처한다.
// 가짜 토큰, 이 파일의 작은 사이트 두 개, 모의 LLM만 쓴다. 임시 데이터 폴더를 지우고 끝난다. 로그인 창이 잠깐 뜬다.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { startMockLlm } from '../fixtures/mock-llm.mjs';
import { specHash } from '../packages/core/dist/index.js';
import { addProfile, e2e, KEY, loadSchema, plainFiles, poll, sessionFile } from './e2e-helpers.mjs';

const TOKEN = `hdr-${randomBytes(12).toString('hex')}`;
const NEXT = `new-${randomBytes(12).toString('hex')}`;
const ENV = 'e0000000000qa';
const CASES = [
  { id: 1, code: 'TC-01', title: '로그인하면 내 정보가 보인다', steps: '', expected: '', path: '/me' },
  { id: 2, code: 'TC-02', title: '주문 목록이 보인다', steps: '', expected: '', path: '/orders' },
];
/** B-7까지의 DB. TC-02에는 캐시가 있다. */
function seed(d, url) {
  loadSchema(d, 'v0.1', 'v0.2-a1', 'v0.2-a2', 'v0.2-a3', 'v0.2-b5', 'v0.2-b7');
  d.exec(`INSERT INTO sites (id, name, last_env_id, created_at) VALUES (1, '내 가게', 1, 1); INSERT INTO test_suites (id, site_id, name, sort) VALUES (1, 1, '주문', 1);
    INSERT INTO app_settings VALUES ('theme', 'github-light'), ('settings', '{"headed":false,"selfHealingEnabled":false}')`);
  d.prepare("INSERT INTO site_environments (id, site_id, env_key, name, base_url, host, production, sort) VALUES (1, 1, ?, 'QA', ?, ?, 0, 1)").run(ENV, url, new URL(url).host);
  d.prepare("INSERT INTO test_runs (id, site_id, env_key, env_name, base_url, headed, model, status, started_at, finished_at) VALUES (1, 1, ?, 'QA', ?, 0, 'old', 'done', 1000, 2000)").run(ENV, url);
  for (const c of CASES) {
    d.prepare('INSERT INTO test_cases (id, suite_id, code, title, path, sort) VALUES (?, 1, ?, ?, ?, ?)').run(c.id, c.code, c.title, c.path, c.id);
    d.prepare("INSERT INTO run_results (run_id, case_id, case_code, case_title, viewport, status, summary, started_at, session_name) VALUES (1, ?, ?, ?, 'pc', 'passed', '예전 요약', 1000, '비로그인')").run(c.id, c.code, c.title);
  }
  const steps = [{ action: 'goto', intent: '주문 화면 열기', relativePath: '/orders' }, { action: 'assert_text_visible', intent: "'주문 목록' 확인", value: '주문 목록' }];
  d.prepare("INSERT INTO cached_steps VALUES (2, 'pc', 1, ?, ?, 1000)").run(specHash(CASES[1]), JSON.stringify(steps));
}
const holds = (r, ...values) => values.some((v) => JSON.stringify(r).includes(v));

const flows = [];
flows.push(e2e({ name: 'auth-headers', label: '실행', calm: true }, async (t) => {
  const { ok, qa, nav, shot, dataDir } = t;
  const [own, ext] = [[], []];
  const record = (list, req) => list.push({ method: req.method, url: req.url, headers: { ...req.headers } });
  const extUrl = await t.serve((req, res) => { record(ext, req); res.writeHead(200, { 'content-type': 'image/svg+xml', 'access-control-allow-origin': '*' }).end('<svg xmlns="http://www.w3.org/2000/svg"/>'); });
  let login = false;
  /** 토큰이 있어야 API가 200이다. 받은 값을 화면과 콘솔에 되돌려 보내고, 외부 리소스와 외부로 가는 리다이렉트가 있다. */
  const url = await t.serve((req, res) => {
    record(own, req);
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const good = token === TOKEN || token === NEXT;
    if (req.url.startsWith('/api/')) return void res.writeHead(good ? 200 : 401, { 'content-type': 'application/json' }).end(JSON.stringify({ token }));
    if (req.url.startsWith('/out')) return void res.writeHead(Number(req.url.slice(5)), { location: `${extUrl}from${req.url}`, 'access-control-allow-origin': '*' }).end();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...(login ? { 'set-cookie': 'sid=fake-cookie; Path=/; HttpOnly; Max-Age=864000' } : {}) });
    const heading = req.url === '/me' ? '내 정보' : req.url === '/orders' ? '주문 목록' : '가게';
    res.end(`<!doctype html><html lang="ko"><title>가게</title><link rel="icon" href="data:,"><h1 id="h">가게</h1><p id="p"></p><a href="/me">내 정보</a><img src="${extUrl}pixel"><img src="/out/302">
      <script>fetch('/out/307').catch(()=>{});fetch('/out/308',{method:'POST',body:'x'}).catch(()=>{});
      fetch('/api/orders').then(async (r) => { const b = await r.json(); h.textContent = r.ok ? '${heading}' : '권한이 없습니다'; p.textContent = '받은 토큰 ' + b.token; console.error('토큰 ' + b.token); });</script></html>`);
  });
  const llm = t.use(await startMockLlm());
  t.db((d) => seed(d, url));
  let logs = '';
  const open = async () => {
    const p = await t.open();
    for (const s of ['stdout', 'stderr']) t.app.process()[s]?.on('data', (b) => { logs += b; });
    await qa(() => { window.seen = []; for (const e of ['run', 'scan', 'changed']) window.qa.on(e, (p) => window.seen.push(p)); });
    return p;
  };
  let page = await open();
  await qa(async ({ api, key }) => {
    const { settings } = await window.qa.getState();
    await window.qa.saveSettings({ ...settings, connection: 'api', provider: 'openai', openaiBaseUrl: api, models: { ...settings.models, openai: { run: 'mock-model', draft: 'mock-draft' } } });
    await window.qa.setApiKey({ provider: 'openai', key });
  }, { api: llm.url, key: KEY });

  const menu = page.getByRole('button', { name: /^세션 선택:/ });
  const box = () => page.getByRole('dialog', { name: '세션 선택' });
  const manager = () => page.getByRole('dialog', { name: '인증 헤더' });
  const openManager = async () => { if (!(await box().isVisible())) await page.getByRole('button', { name: /^세션 선택:/ }).click(); await page.getByRole('button', { name: '관리자 인증 헤더' }).press('Enter'); await manager().waitFor(); };
  const closeAll = async () => { await page.keyboard.press('Escape'); await manager().waitFor({ state: 'detached' }); if (await box().isVisible()) await page.keyboard.press('Escape'); await box().waitFor({ state: 'detached' }); };
  const state = async () => (await qa(async () => (await window.qa.getState()).sites[0].envs[0].sessions[0]));
  const start = (caseIds = [1, 2]) => qa((c) => window.qa.startRun({ siteId: 1, envId: 1, caseIds: c, viewports: ['pc'], headed: false }).then((r) => r.runId, (e) => e.message), caseIds);
  const run = async (caseIds) => { const id = await start(caseIds); assert.equal(typeof id, 'number', String(id)); await t.ended(id); return qa((i) => window.qa.getRun({ runId: i }), id); };
  const runs = () => qa(async () => (await window.qa.listRuns()).length);
  const blocked = async (...why) => {
    const before = [own.length, await runs()];
    const message = String(await start());
    for (const w of why) assert.ok(message.includes(w), `'${w}'를 알려야 한다: ${message}`);
    await page.waitForTimeout(500);
    assert.deepEqual([own.length, await runs()], before, '막힌 실행은 요청도 기록도 남기지 않아야 한다');
  };
  const files = () => (existsSync(join(dataDir, 'sessions')) ? readdirSync(join(dataDir, 'sessions'), { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => f.name) : []);
  const bar = () => page.getByRole('main').locator('.card').first();
  /** 등록한 사이트로 간 요청에는 모두 값이 있고, 외부로 간 요청에는 하나도 없는지 */
  const delivered = (from, token) => {
    const [mine, others] = [own.slice(from[0]), ext.slice(from[1])];
    assert.ok(mine.length > 0 && mine.every((r) => r.headers.authorization === `Bearer ${token}`), `등록한 사이트의 모든 요청에 붙어야 한다: ${JSON.stringify(mine.filter((r) => !r.headers.authorization).map((r) => r.url))}`);
    for (const p of ['/pixel', '/from/out/302', '/from/out/307', '/from/out/308']) assert.ok(others.some((r) => r.url === p), `외부 서버가 ${p}를 받아야 검사가 의미 있다`);
    assert.deepEqual(others.filter((r) => holds(r, TOKEN, NEXT)), [], '외부 서버에 토큰이 가면 안 된다');
  };

  // 1. 옮긴 DB와 비로그인
  await nav(/내 가게/);
  assert.equal(t.db((d) => d.prepare('PRAGMA user_version').get().user_version), 7);
  assert.equal(await qa(async () => (await window.qa.getResult({ resultId: 1 })).headerNames), null);
  const guest = await run([2]);
  assert.deepEqual(guest.results.map((r) => [r.status, r.headerNames]), [['failed', []]], '헤더가 없으면 401이라 실패해야 한다');
  ok('v6 DB: 과거 결과는 헤더 기록 없음. 비로그인은 401로 실패');

  // 2. 헤더 등록
  await nav(/내 가게/);
  await addProfile(page, '관리자');
  await page.keyboard.press('Escape');
  await blocked("'관리자' 세션에 로그인이 필요합니다", '인증 헤더를 등록');
  await openManager();
  const [name, value] = [() => manager().getByLabel('헤더 이름'), () => manager().getByLabel('헤더 값')];
  const refused = async (n, v, why) => {
    await name().fill(n);
    await value().fill(v);
    await value().press('Enter');
    const alert = manager().getByRole('alert');
    await alert.getByText(why).waitFor();
    assert.ok(!holds(await alert.innerText(), v), '거부 문구에 입력한 값이 없어야 한다');
    assert.equal(await value().inputValue(), '', '실패해도 값은 입력 칸에 남지 않아야 한다');
  };
  await refused('Cookie', TOKEN, '등록할 수 없습니다');
  await refused(`Bearer-${TOKEN}`, TOKEN, '토큰으로 보이는 값');
  await name().fill('X-Env');
  await value().fill('123');
  await value().press('Enter');
  await manager().getByText('6자보다 짧아').waitFor();
  await name().fill('Authorization');
  assert.equal(await value().getAttribute('type'), 'password');
  await value().fill(`Bearer ${TOKEN}`);
  await value().press('Enter');
  await manager().getByText('암호화해 저장했습니다.').waitFor();
  assert.deepEqual([await name().inputValue(), await value().inputValue()], ['', '']);
  assert.ok(!holds(await page.content(), TOKEN), '저장한 뒤 화면에 값이 없어야 한다');
  await manager().getByRole('button', { name: 'X-Env 삭제' }).press('Enter');
  await manager().getByRole('button', { name: 'X-Env 정말 삭제' }).press('Enter');
  await manager().getByText('X-Env 헤더를 삭제했습니다.').waitFor();
  assert.deepEqual(await manager().getByRole('listitem').filter({ hasText: '••••••' }).locator('span.font-mono').allInnerTexts(), ['Authorization: ••••••']);
  await shot('13-auth-headers');
  await t.themes('13-auth-headers');
  await closeAll();
  await bar().getByText('헤더 1', { exact: true }).waitFor();
  assert.deepEqual(files(), ['headers.enc']);
  assert.deepEqual(await state(), { profileKey: (await state()).profileKey, status: 'ready', at: null, expiresAt: (await state()).headersExpiresAt, note: null, login: { status: 'none', expiresAt: null, note: null }, headerNames: ['Authorization'], headersStatus: 'ready', headersAt: (await state()).headersAt, headersExpiresAt: (await state()).headersExpiresAt, headersNote: null });
  ok('키보드로 등록·삭제, 예약된 이름과 이름 칸의 토큰 거부, 짧은 값 안내, 저장한 뒤 화면에 값 없음');

  // 3. 헤더만으로 AI 실행과 캐시 실행
  let from = [own.length, ext.length];
  const mixed = await run();
  assert.deepEqual(mixed.results.map((r) => [r.caseCode, r.status, r.executionMode, r.headerNames]), [['TC-01', 'passed', 'ai', ['Authorization']], ['TC-02', 'passed', 'cached', ['Authorization']]]);
  delivered(from, TOKEN);
  assert.ok(llm.requests.length > 0 && holds(llm.requests.map((r) => r.body), '받은 토큰 [가려진 값'), 'AI에는 값 대신 표시를 보내야 한다');
  assert.ok(!holds(llm.requests.map((r) => r.body), TOKEN), 'AI에 토큰을 보내면 안 된다');
  await page.getByRole('button', { name: '통과 · 보기' }).first().click();
  await page.getByText('인증 헤더: Authorization').waitFor();
  await page.getByRole('main').getByText('헤더 1', { exact: true }).first().waitFor();
  await page.getByText(/^Console 에러/).click();
  await page.getByText('토큰 ••••••').first().waitFor();
  await shot('13b-auth-headers-report');
  await t.themes('13b-auth-headers-report');
  ok('헤더만 등록한 프로필: AI·캐시 실행 모두 API 200 통과. 302·307·308과 외부 리소스를 받은 외부 서버에 토큰 0건, AI 요청에도 없음');

  // 4. 로그인도 하고, 로그인만 지운다
  await nav(/내 가게/);
  await page.getByRole('button', { name: /^세션 선택:/ }).click();
  from = [own.length, ext.length];
  login = true;
  await page.getByRole('button', { name: '관리자 로그인', exact: true }).click();
  await poll(() => own.length > from[0], '로그인 창이 사이트를 열지 않았다');
  assert.match(await qa(() => window.qa.saveHeader({ envId: 1, profileKey: 'default', name: 'X-A', value: 'value', replace: false }).then(() => '저장됨', (e) => e.message)), /로그인 창을 먼저 닫아/);
  await page.waitForTimeout(500);
  login = false;
  await page.getByRole('button', { name: '로그인 완료 · 저장' }).click();
  await page.getByText('로그인 창이 열려 있습니다.').waitFor({ state: 'detached' });
  assert.ok(own.slice(from[0]).every((r) => !r.headers.authorization), '로그인 창에는 헤더가 붙지 않아야 한다');
  assert.deepEqual(files().sort(), ['headers.enc', 'storageState.enc']);
  from = [own.length, ext.length];
  await run([2]);
  delivered(from, TOKEN);
  assert.ok(own.slice(from[0]).every((r) => r.headers.cookie === 'sid=fake-cookie'), '쿠키도 함께 보내야 한다');
  await menu.click();
  await page.getByRole('button', { name: '관리자 로그인 삭제' }).click();
  await box().getByText('지운 뒤에는 인증 헤더만으로 실행하고 스캔합니다.').waitFor();
  await shot('13c-auth-headers-login-only');
  await t.themes('13c-auth-headers-login-only');
  await page.getByRole('button', { name: '관리자 로그인 삭제' }).click();
  await poll(async () => files().join() === 'headers.enc', '로그인만 지워져야 한다');
  await menu.click();
  await box().waitFor({ state: 'detached' });
  ok('로그인 창에는 헤더 없음. 쿠키와 함께 보내고, 로그인만 지우면 헤더로 실행된다고 먼저 알림');

  // 5. 손상과 만료
  const { profileKey } = await state();
  const file = join(dirname(sessionFile(dataDir, 1, ENV, profileKey)), 'headers.enc');
  const good = readFileSync(file, 'utf8');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(good), data: 'AAAA' }));
  await blocked("'관리자' 세션을 쓸 수 없습니다", '인증 헤더를 복호화할 수 없습니다', 'TC-01');
  await page.getByRole('status').getByText('인증 헤더를 복호화할 수 없습니다').waitFor();
  await bar().getByText('⚠ 헤더 손상', { exact: true }).waitFor();
  await openManager();
  assert.equal(await name().count(), 0, '손상된 파일에는 추가할 수 없어야 한다');
  await manager().getByRole('button', { name: '인증 헤더 모두 삭제' }).waitFor();
  await shot('13d-auth-headers-damaged');
  await closeAll();
  writeFileSync(file, good);
  // 저장한 지 8일이 지난 것으로 바꾼다.
  await t.app.evaluate(async ({ safeStorage }, path) => {
    const fs = process.getBuiltinModule('node:fs');
    const saved = JSON.parse(fs.readFileSync(path, 'utf8'));
    const list = JSON.parse((await safeStorage.decryptStringAsync(Buffer.from(saved.data, 'base64'))).result).map((h) => ({ ...h, savedAt: h.savedAt - 8 * 86_400_000 }));
    fs.writeFileSync(path, JSON.stringify({ ...saved, data: (await safeStorage.encryptStringAsync(JSON.stringify(list))).toString('base64') }));
  }, file);
  await blocked('인증 헤더의 보관 기한이 지났습니다: Authorization');
  await openManager();
  await manager().getByRole('button', { name: 'Authorization 새 값으로 교체' }).click();
  await manager().getByLabel('Authorization의 새 값').fill(`Bearer ${NEXT}`);
  await manager().getByRole('button', { name: '교체', exact: true }).click();
  await manager().getByText('암호화해 저장했습니다.').waitFor();
  await closeAll();
  ok('헤더 손상·만료: 어떤 헤더인지 알리고 요청 없이 차단, 새 값으로 교체하면 다시 사용');

  // 6. 재스캔
  await poll(async () => (await state()).status === 'ready', '교체한 뒤에는 쓸 수 있어야 한다');
  from = [own.length, ext.length];
  await page.getByRole('button', { name: 'URL 재스캔' }).click();
  await page.getByText('사이트 구조를 다시 수집했습니다.').waitFor();
  delivered(from, NEXT);
  await page.getByRole('alert').waitFor({ state: 'detached' });
  ok('재스캔: 등록한 사이트에만 새 값을 보내고 외부에는 0건');

  // 7. 화면과 IPC로 나간 것 전부
  const ipc = await qa(async () => {
    const all = await window.qa.listRuns();
    return JSON.stringify([window.seen, await window.qa.getState(), await window.qa.getSite({ siteId: 1 }), all, await Promise.all(all.flatMap((r) => r.results).map((r) => window.qa.getResult({ resultId: r.id }))), await window.qa.getBatch(), await window.qa.countSessions()]);
  });
  assert.ok(ipc.includes('Authorization') && !holds(ipc, TOKEN) && !holds(ipc, NEXT), 'IPC 응답과 이벤트에 값이 없어야 한다');
  ok('IPC 응답과 이벤트에는 헤더 이름만 있고 값은 0건');

  // 8. 주소 변경
  const moved = new URL(url);
  moved.hostname = 'localhost';
  await page.getByRole('button', { name: '환경 편집' }).click();
  await page.getByLabel('환경 1 URL').fill(moved.href);
  await page.getByRole('dialog').getByRole('button', { name: '저장' }).click();
  await page.getByRole('list', { name: '지워지는 로그인 세션' }).getByText('QA · 주소 변경 · 관리자 (인증 헤더)').waitFor();
  assert.deepEqual(files(), ['headers.enc'], '확인하기 전에는 지우지 않아야 한다');
  await shot('13e-auth-headers-drops');
  await page.getByRole('button', { name: '세션을 지우고 저장' }).click();
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  assert.deepEqual([files(), (await state()).status], [[], 'none']);
  ok('주소를 바꾸면 헤더도 지워진다고 알리고, 확인하면 파기');

  // 9. 전체 삭제
  await openManager();
  await name().fill('Authorization');
  await value().fill(`Bearer ${TOKEN}`);
  await value().press('Enter');
  await manager().getByText('암호화해 저장했습니다.').waitFor();
  await closeAll();
  await nav('설정');
  await page.getByRole('button', { name: '저장된 모든 세션 삭제' }).click();
  const confirm = page.getByRole('dialog', { name: '저장된 모든 세션 삭제' });
  await confirm.getByText('에 등록한 인증 헤더도 모두 지웁니다.').waitFor();
  await shot('13f-auth-headers-clear-all');
  await confirm.getByRole('button', { name: '모두 삭제' }).click();
  await page.getByText('저장된 모든 로그인 세션과 인증 헤더를 삭제했습니다.').waitFor();
  assert.deepEqual(files(), []);
  // 다시 등록한 채로 끝내, 암호화된 파일이 있는 데이터 폴더에서 평문을 찾는다.
  await qa(([k, v]) => window.qa.saveHeader({ envId: 1, profileKey: k, name: 'Authorization', value: v, replace: false }), [profileKey, `Bearer ${TOKEN}`]);
  await t.close();
  assert.deepEqual([files(), plainFiles(dataDir, [TOKEN, NEXT])], [['headers.enc'], []]);
  assert.ok(!holds(logs, TOKEN, NEXT), '앱의 로그에 값이 없어야 한다');
  ok('전체 삭제에 인증 헤더 포함. 데이터 폴더(UTF-8·UTF-16·base64)와 앱 로그에 토큰 없음');
}));

flows.push(e2e({ name: 'auth-headers', label: '화면', calm: true, missingShots: true }, async (t) => {
  const { qa, nav, ok } = t;
  const url = await t.serve((_req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><title>가게</title><link rel="icon" href="data:,"><h1>주문 목록</h1>'); });
  t.db((d) => seed(d, url));
  const page = await t.open();
  const names = Array.from({ length: 10 }, (_, i) => `X-Company-Internal-Gateway-Access-Permission-Header-Number-${'ABCDEFGHIJ'[i]}`.padEnd(64, '-z').slice(0, 64));
  await qa(async (list) => {
    const { key } = await window.qa.saveProfile({ siteId: 1, name: '아주 긴 이름을 가진 운영 관리자 세션 프로필입니다 정말로요', memo: '실결제가 일어나니 주의하고 끝나면 꼭 취소해 주세요', useIn: 1 });
    for (const name of list) await window.qa.saveHeader({ envId: 1, profileKey: key, name, value: 'fake-value-1', replace: false });
  }, names);
  const { runId } = await qa(() => window.qa.startRun({ siteId: 1, envId: 1, caseIds: [2], viewports: ['pc'], headed: false }));
  await t.ended(runId);
  const inside = async (dialog) => assert.deepEqual(await dialog.evaluate((d) => [d, ...d.querySelectorAll('*')].filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline' && !e.matches('.sr-only, .truncate, input')).map((e) => `${e.tagName} ${e.textContent.slice(0, 40)}`)), [], '창 안에서 가로로 넘치면 안 된다');
  await nav(/내 가게/);
  await page.getByRole('main').getByText('헤더 10', { exact: true }).first().waitFor();
  await t.themes('13g-auth-headers-workspace');
  await t.narrow('13g-auth-headers-workspace-narrow', async () => {
    await page.getByRole('button', { name: /^세션 선택:/ }).click();
    const box = page.getByRole('dialog', { name: '세션 선택' });
    await box.waitFor();
    await inside(box);
    await t.shot('13h-auth-headers-menu-narrow');
    await page.getByRole('button', { name: /인증 헤더$/ }).click();
    const manager = page.getByRole('dialog', { name: '인증 헤더' });
    for (const n of names) await manager.getByText(n).waitFor();
    assert.equal(await manager.getByLabel('헤더 이름').count(), 0, '10개를 채우면 추가할 수 없어야 한다');
    await inside(manager);
    await t.shot('13i-auth-headers-manager-narrow');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
  });
  await page.getByRole('button', { name: '통과 · 보기' }).nth(1).click();
  await page.getByText(`인증 헤더: ${names[0]}`).waitFor();
  await t.narrow('13j-auth-headers-report-narrow');
  await nav('대시보드');
  await page.getByRole('main').getByText('헤더 10', { exact: true }).first().waitFor();
  await t.themes('13k-auth-headers-dashboard');
  await t.narrow('13k-auth-headers-dashboard-narrow');
  await nav('설정');
  await t.themes('13l-auth-headers-settings');
  await t.narrow('13l-auth-headers-settings-narrow');
  ok('64자 이름 10개: 워크스페이스, 세션 메뉴, 헤더 관리, 리포트, 대시보드, 설정이 최소 창에서 넘치지 않음');
}));

// 다른 흐름이 띄우는 창이 포커스를 가져가지 않게, 앞의 흐름이 끝난 뒤에 한다.
await Promise.all(flows);
flows.push(e2e({ name: 'auth-headers', label: '키보드', calm: true, missingShots: true }, async (t) => {
  const { qa, nav, ok, dataDir } = t;
  const url = await t.serve((_req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'sid=fake-cookie; Path=/; Max-Age=864000' }).end('<!doctype html><title>가게</title><link rel="icon" href="data:,"><h1>주문 목록</h1>'); });
  t.db((d) => seed(d, url));
  const page = await t.open();
  const names = Array.from({ length: 10 }, (_, i) => `X-Key-${'ABCDEFGHIJ'[i]}`);
  const { key: profileKey } = await qa(() => window.qa.saveProfile({ siteId: 1, name: '관리자', memo: '', useIn: 1 }));
  const file = join(dirname(sessionFile(dataDir, 1, ENV, profileKey)), 'headers.enc');
  const add = (list) => qa(async ([key, l]) => { for (const name of l) await window.qa.saveHeader({ envId: 1, profileKey: key, name, value: 'fake-value-1', replace: false }); }, [profileKey, list]);
  const login = async () => {
    await page.reload();
    await nav(/내 가게/);
    await qa((key) => window.qa.startLogin({ envId: 1, profileKey: key }), profileKey);
    await page.getByRole('button', { name: '로그인 완료 · 저장' }).click();
    await page.getByText('로그인 창이 열려 있습니다.').waitFor({ state: 'detached' });
  };
  const menu = page.getByRole('button', { name: /^세션 선택:/ });
  const box = page.getByRole('dialog', { name: '세션 선택' });
  const manager = page.getByRole('dialog', { name: '인증 헤더' });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const esc = () => page.keyboard.press('Escape');
  const shown = async (...expected) => {
    await page.waitForTimeout(150);
    assert.deepEqual([await box.isVisible(), await manager.isVisible()], expected, '[세션 메뉴, 헤더 관리]가 열려 있는지');
  };
  const focused = (locator) => locator.evaluate((e) => e === document.activeElement);
  const openManager = async () => { await menu.click(); await button('관리자 인증 헤더').press('Enter'); await manager.waitFor(); };
  /** 헤더 관리에서 Esc 한 번에 그 창만, 다시 한 번에 세션 메뉴만 닫히는지 */
  const closesOneByOne = async () => { await esc(); await shown(true, false); await esc(); await shown(false, false); assert.ok(await focused(menu), '메뉴를 닫으면 버튼으로 돌아가야 한다'); };
  // 하나가 실패해도 나머지를 확인해 한꺼번에 알린다. 시작할 때마다 화면을 새로 연다.
  const failed = [];
  const check = async (what, body) => {
    await page.reload();
    await nav(/내 가게/);
    await menu.waitFor();
    page.setDefaultTimeout(5000);
    try { await body(); } catch (e) { failed.push(`${what}: ${String(e.message).split('\n').slice(0, 1)}`); } finally { page.setDefaultTimeout(20_000); }
  };

  await add(names);
  await check('10개가 찬 상태에서 교체', async () => {
    await openManager();
    await button('X-Key-A 새 값으로 교체').press('Enter');
    await manager.getByLabel('X-Key-A의 새 값').fill('fake-value-2');
    await page.keyboard.press('Enter');
    await manager.getByText('암호화해 저장했습니다.').waitFor();
    await closesOneByOne();
  });
  await check('저장하는 사이에 옮긴 포커스', async () => {
    await openManager();
    await button('X-Key-B 새 값으로 교체').press('Enter');
    await manager.getByLabel('X-Key-B의 새 값').fill('fake-value-2');
    // 저장을 보낸 바로 뒤, 답이 오기 전에 다른 버튼으로 옮긴다.
    await manager.getByRole('button', { name: '교체', exact: true }).evaluate((b) => { b.form.requestSubmit(); [...document.querySelectorAll('[role="dialog"] button')].find((x) => x.textContent === '닫기').focus(); });
    await manager.getByText('암호화해 저장했습니다.').waitFor();
    assert.ok(await focused(button('닫기')), '사용자가 옮긴 포커스를 뺏으면 안 된다');
  });
  await check('10개가 찬 상태에서 삭제', async () => {
    await openManager();
    await button('X-Key-J 삭제').press('Enter');
    await button('X-Key-J 정말 삭제').press('Enter');
    await manager.getByText('X-Key-J 헤더를 삭제했습니다.').waitFor();
    await poll(() => focused(manager.getByLabel('헤더 이름')), '삭제하면 이름 칸으로 가야 한다');
    await button('X-Key-I 삭제').press('Enter');
    await button('X-Key-I 정말 삭제').press('Enter');
    await manager.getByText('X-Key-I 헤더를 삭제했습니다.').waitFor();
    await poll(() => focused(manager.getByLabel('헤더 이름')), '삭제하면 이름 칸으로 가야 한다');
    await closesOneByOne();
  });
  await check('겹친 창과 누르고 있는 Esc', async () => {
    await openManager();
    await page.keyboard.down('Escape');
    await page.keyboard.down('Escape');
    await page.keyboard.up('Escape');
    await shown(true, false);
    await button('관리자 편집').click();
    const form = page.getByRole('dialog', { name: '세션 편집' });
    await form.waitFor();
    await esc();
    await form.waitFor({ state: 'detached' });
    await shown(true, false);
    await esc();
    await shown(false, false);
  });
  await check('한글 조합 중의 Esc', async () => {
    await openManager();
    await manager.getByLabel('헤더 이름').evaluate((e) => e.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true })));
    await shown(true, true);
    await closesOneByOne();
  });
  await check('메뉴 밖으로 옮긴 포커스', async () => {
    await menu.click();
    await button('환경 편집').focus();
    await esc();
    await shown(false, false);
    assert.ok(await focused(button('환경 편집')), '사용자가 옮긴 포커스를 뺏으면 안 된다');
  });
  await check('펼친 select', async () => {
    await page.getByRole('button', { name: 'TC-01 편집' }).click();
    const editor = page.getByRole('dialog', { name: 'TC-01 편집' });
    const select = editor.locator('select').first();
    const unfolded = () => select.evaluate((e) => e.matches(':open'));
    // 다른 창이 앞에 오면 목록이 저절로 닫히므로, 펼쳐진 것을 확인하고 누른다.
    await t.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].focus());
    await poll(async () => { if (!(await unfolded())) await select.click(); await page.waitForTimeout(100); return unfolded(); }, '선택 목록이 펼쳐지지 않았다', 5000);
    await esc();
    await poll(async () => !(await unfolded()), '선택 목록이 닫히지 않았다', 5000);
    assert.ok(await editor.isVisible(), '선택 목록만 닫혀야 한다');
    await esc();
    await editor.waitFor({ state: 'detached' });
  });
  await check('다른 화면의 창에서 사라진 포커스', async () => {
    await nav('설정');
    await button('저장된 모든 세션 삭제').click();
    const dialog = page.getByRole('dialog', { name: '저장된 모든 세션 삭제' });
    await dialog.waitFor();
    await page.evaluate(() => document.activeElement.blur());
    await esc();
    await dialog.waitFor({ state: 'detached' });
  });
  await login();
  await check('로그인 삭제 확인을 띄운 채 닫기', async () => {
    for (const close of [esc, () => page.getByRole('heading', { name: '내 가게' }).click()]) {
      await menu.click();
      await button('관리자 로그인 삭제').press('Enter');
      await box.getByText('로그인만 삭제').waitFor();
      await close();
      await shown(false, false);
      await menu.click();
      assert.equal(await button('관리자 로그인 삭제').innerText(), '로그인 삭제');
      await menu.click();
    }
  });
  await check('헤더가 있을 때 로그인 삭제', async () => {
    await menu.click();
    await button('관리자 로그인 삭제').press('Enter');
    await box.getByText('로그인만 삭제').waitFor();
    await button('관리자 로그인 삭제').press('Enter');
    await button('관리자 로그인 삭제').waitFor({ state: 'detached' });
    await esc();
    await shown(false, false);
    assert.ok(await focused(menu));
  });
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), data: 'AAAA' }));
  await check('손상된 헤더 모두 삭제', async () => {
    await openManager();
    await button('인증 헤더 모두 삭제').press('Enter');
    await manager.getByText('인증 헤더를 모두 삭제했습니다.').waitFor();
    await closesOneByOne();
  });
  await qa((key) => window.qa.clearHeaders({ envId: 1, profileKey: key }).catch(() => {}), profileKey);
  await login();
  await check('헤더가 없을 때 로그인 삭제', async () => {
    await menu.click();
    await button('관리자 로그인 삭제').press('Enter');
    await button('관리자 로그인 삭제').waitFor({ state: 'detached' });
    await esc();
    await shown(false, false);
  });
  assert.deepEqual(failed, []);
  ok('Esc: 교체·삭제·모두 삭제·로그인 삭제로 버튼이 사라져도 맨 위의 창 하나만 닫힘. 조합 중이거나 select를 펼쳤으면 닫지 않고, 옮긴 포커스는 그대로');
}));

if ((await Promise.all(flows)).every(Boolean)) console.log('인증 헤더 E2E 통과');
