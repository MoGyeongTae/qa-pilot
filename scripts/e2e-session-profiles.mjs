// 커스텀 환경과 세션 프로필을 실제 Electron 앱으로 확인한다.
// [실행] v5 DB → 환경 이름 변경·추가 → 프로필 2개를 만들어 환경별 로그인 → 한 실행에서 비로그인(403)·판매자·관리자를 섞음 → 같은 세션끼리 비교
//        → 미로그인·만료·손상·삭제된 세션 차단 → 호스트 변경 때 파기 → 전체 삭제.
// [스캔] https에 로그인한 세션이 http 스캔에 쓰이지 않음, 스캔하는 동안 모든 세션 삭제가 잠겼다가 풀림.
// [화면] 환경 12개, 긴 이름과 메모를 최소 창에서 본다. QA_PILOT_SHOT_DIR을 지정하면 6종 테마로 캡처한다.
// 가짜 쿠키를 주는 이 파일의 작은 사이트와 저장된 캐시만 쓰고 AI는 부르지 않는다. 임시 데이터 폴더를 지우고 끝난다. 로그인 창이 잠깐 뜬다.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { specHash } from '../packages/core/dist/index.js';
import { addProfile, e2e, loadSchema, plainFiles, poll, sessionFile } from './e2e-helpers.mjs';

const SID = Object.fromEntries(['seller', 'admin'].map((role) => [role, `ck-${role}-${randomBytes(12).toString('hex')}`]));
const roleOf = (req) => Object.keys(SID).find((r) => (req.headers.cookie ?? '').includes(`sid=${SID[r]}`)) ?? 'guest';
/** 관리자 화면은 역할에 따라 다르게 보이고, 비로그인이면 API가 403을 준다. login에 역할을 넣은 동안 첫 화면을 열면 그 역할로 로그인된다. */
const shop = (site) => (req, res) => {
  const role = roleOf(req);
  site.requests.push(`${req.url} ${role}`);
  if (req.url === '/api/orders') return void res.writeHead(role === 'guest' ? 403 : 200, { 'content-type': 'application/json' }).end(JSON.stringify({ role }));
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...(req.url === '/' && site.login ? { 'set-cookie': `sid=${SID[site.login]}; Path=/; HttpOnly; Max-Age=864000` } : {}) });
  const script = "fetch('/api/orders').then(async (r) => { h.textContent = r.ok ? '주문 목록 · ' + (await r.json()).role : '권한이 없습니다'; })";
  res.end(`<!doctype html><html lang="ko"><title>가게</title><link rel="icon" href="data:,"><h1 id="h">가게</h1>${req.url === '/orders' ? `<script>${script}</script>` : ''}</html>`);
};
const newSite = () => ({ login: null, requests: [] });

const CASES = [['비로그인은 주문을 볼 수 없다', '권한이 없습니다'], ['판매자에게 주문이 보인다', '주문 목록 · seller'], ['주문 화면이 열린다', '주문 목록']]
  .map(([title, text], i) => ({ id: i + 1, code: `TC-0${i + 1}`, title, steps: '', expected: '', path: '/orders', text }));
const RULE = [{ kind: 'http', status: 403, pattern: '/api/orders', required: true }];
/** v0.2 B-6까지의 DB. Local 환경에서 비로그인으로 실행한 기록과 모든 케이스의 캐시가 있다. */
function seed(d, url) {
  loadSchema(d, 'v0.1', 'v0.2-a1', 'v0.2-a2', 'v0.2-a3', 'v0.2-b5');
  d.exec(`INSERT INTO sites (id, name, last_env_id, created_at) VALUES (1, '내 가게', 1, 1); INSERT INTO test_suites (id, site_id, name, sort) VALUES (1, 1, '주문', 1);
    INSERT INTO app_settings VALUES ('theme', 'github-light'), ('settings', '{"headed":false,"selfHealingEnabled":false}')`);
  d.prepare("INSERT INTO site_environments (id, site_id, kind, base_url, host) VALUES (1, 1, 'local', ?, ?)").run(url, new URL(url).host);
  d.prepare("INSERT INTO test_runs VALUES (1, 1, 'local', ?, 0, 'old', 'done', 1000, 2000)").run(url);
  for (const c of CASES) {
    d.prepare('INSERT INTO test_cases (id, suite_id, code, title, path, sort, expected_errors_json) VALUES (?, 1, ?, ?, ?, ?, ?)').run(c.id, c.code, c.title, c.path, c.id, JSON.stringify(c.id === 1 ? RULE : []));
    const steps = [{ action: 'goto', intent: '주문 화면 열기', relativePath: '/orders' }, { action: 'assert_text_visible', intent: `'${c.text}' 문구 확인`, value: c.text }];
    d.prepare("INSERT INTO cached_steps VALUES (?, 'pc', 1, ?, ?, 1000)").run(c.id, specHash(c), JSON.stringify(steps));
    d.prepare("INSERT INTO run_results (run_id, case_id, case_code, case_title, viewport, status, summary, started_at, execution_mode) VALUES (1, ?, ?, ?, 'pc', ?, '예전 요약', 1000, 'cached')").run(c.id, c.code, c.title, c.id === 1 ? 'passed' : 'failed');
  }
}
/** 세션 선택 창. 열고 닫는 것은 키보드로 한다. */
const sessionMenu = (page) => {
  const box = page.getByRole('dialog', { name: '세션 선택' });
  const button = page.getByRole('button', { name: /^세션 선택:/ });
  return {
    box, button,
    async open() { if (!(await box.isVisible())) { await button.focus(); await page.keyboard.press('Enter'); } await box.waitFor(); },
    async close() { await page.keyboard.press('Escape'); await box.waitFor({ state: 'detached' }); assert.ok(await button.evaluate((e) => e === document.activeElement), '닫으면 여는 버튼으로 초점이 돌아와야 한다'); },
  };
};

const flows = [];
flows.push(e2e({ name: 'session-profiles', label: '실행', calm: true, missingShots: true }, async (t) => {
  const { ok, qa, nav, shot, dataDir } = t;
  const [local, prod] = [newSite(), newSite()];
  const [url, prodUrl] = [await t.serve(shop(local)), await t.serve(shop(prod))];
  t.db((d) => seed(d, url));
  let page = await t.open();
  let menu = sessionMenu(page);
  const openSite = () => nav(/내 가게/);
  const state = () => qa(async () => (await window.qa.getState()).sites[0]);
  const envNamed = async (name) => (await state()).envs.find((e) => e.name === name);
  const profileNamed = async (name) => (await state()).profiles.find((p) => p.name === name);
  const noToast = () => page.getByRole('alert').waitFor({ state: 'detached' });
  /** 막대의 [환경] [세션] [메모] 태그 */
  const tags = (scope = page.getByRole('main').locator('.card').first()) => scope.getByRole('group', { name: '환경과 세션' }).first().locator('.tag .truncate').allInnerTexts();
  const tagged = (want, scope) => poll(async () => JSON.stringify(await tags(scope)) === JSON.stringify(want), `태그가 ${want.join(' / ')}이어야 한다`, 10_000);
  const useEnv = (name) => envNamed(name).then((e) => page.getByLabel('환경', { exact: true }).selectOption(String(e.id)));
  const pick = async (name) => { await menu.open(); await page.getByLabel(`${name} 세션 사용`, { exact: true }).check(); await menu.close(); };
  /** 로그인 창에서 그 역할로 로그인하고 저장한다. */
  const login = async (site, role, button) => {
    await menu.open();
    site.login = role;
    const before = site.requests.length;
    await page.getByRole('button', { name: button, exact: true }).click();
    await poll(() => site.requests.length > before, '로그인 창이 사이트를 열지 않았다');
    await page.waitForTimeout(500);
    site.login = null;
    await page.getByRole('button', { name: '로그인 완료 · 저장' }).click();
    await page.getByText('로그인 창이 열려 있습니다.').waitFor({ state: 'detached' });
    await page.locator('main .badge', { hasText: '🔐 저장됨' }).waitFor();
  };
  const editCase = async (code, session) => {
    await page.getByRole('button', { name: `${code} 편집` }).click();
    await page.getByLabel('실행할 세션').selectOption({ label: session });
    await page.getByRole('dialog').getByRole('button', { name: '저장' }).click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
  };
  const start = (envId, caseIds = [1, 2, 3]) => qa(([e, c]) => window.qa.startRun({ siteId: 1, envId: e, caseIds: c, viewports: ['pc'], headed: false }).then((r) => r.runId, (x) => x.message), [envId, caseIds]);
  const run = async (envId, caseIds) => {
    const from = local.requests.length;
    const id = await start(envId, caseIds);
    assert.equal(typeof id, 'number', String(id));
    await t.ended(id);
    return { id, ...(await qa((i) => window.qa.getRun({ runId: i }), id)), api: local.requests.slice(from).filter((r) => r.startsWith('/api/orders')) };
  };
  const runs = () => qa(async () => (await window.qa.listRuns()).length);
  /** 실행이 시작되지 않고, 이유를 알리고, 사이트에 요청하지도 기록을 만들지도 않는지 */
  const blocked = async (envId, ...why) => {
    const before = [local.requests.length, prod.requests.length, await runs()];
    const message = String(await start(envId));
    for (const w of why) assert.ok(message.includes(w), `'${w}'를 알려야 한다: ${message}`);
    await page.waitForTimeout(700);
    assert.deepEqual([local.requests.length, prod.requests.length, await runs()], before, '막힌 실행은 요청도 기록도 남기지 않아야 한다');
  };
  const files = () => (existsSync(join(dataDir, 'sessions')) ? readdirSync(join(dataDir, 'sessions'), { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).length : 0);

  // 1. v5에서 옮긴 직후
  await openSite();
  await tagged(['Local', '🔓 비로그인']);
  const before = await state();
  assert.deepEqual([before.profiles, before.envs.map((e) => [e.key, e.sessionKey])], [[], [['local', 'none']]], '세션이 없던 사이트에는 기본 세션을 만들지 않는다');
  await page.getByRole('button', { name: '통과 · 보기' }).click();
  await tagged(['Local', '세션 기록 없음'], page.getByRole('main'));
  await openSite();
  ok('v5 DB: 이력 유지, 과거 결과는 "세션 기록 없음", 세션이 없던 환경은 비로그인');

  // 2. 환경 이름 변경과 추가
  await page.getByRole('button', { name: '환경 편집' }).click();
  await page.getByLabel('환경 1 이름').fill('QA');
  await page.getByRole('button', { name: '+ 환경 추가' }).click();
  await page.getByLabel('환경 2 이름').fill('운영(KR)');
  await page.getByLabel('환경 2 URL').fill(prodUrl);
  await page.getByLabel('운영(KR) 운영 환경').check();
  await page.getByRole('dialog').getByRole('button', { name: '저장' }).click();
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  await tagged(['QA', '🔓 비로그인']);
  const [qaEnv, krEnv] = (await state()).envs;
  assert.deepEqual([qaEnv.id, qaEnv.key, qaEnv.production, krEnv.name, krEnv.production], [1, 'local', false, '운영(KR)', true], '이름을 바꿔도 같은 환경이어야 한다');
  assert.equal((await qa(() => window.qa.getRun({ runId: 1 }))).envName, 'Local', '과거 리포트에는 실행할 때의 이름이 남아야 한다');
  await page.getByRole('button', { name: '통과 · 보기' }).waitFor();
  ok('환경 이름을 바꾸고 추가해도 같은 환경의 이력 유지, 과거 리포트는 당시 이름');

  // 3. 프로필과 환경별 로그인
  const secret = 'password=hunter2-secret';
  const refused = await qa((memo) => window.qa.saveProfile({ siteId: 1, name: '비밀', memo }).then(() => '저장됨', (e) => e.message), secret);
  assert.ok(refused !== '저장됨' && !refused.includes('hunter2'), `비밀 값은 거부하고 다시 보여 주지 않아야 한다: ${refused}`);
  await addProfile(page, '판매자', '실결제 주의');
  await tagged(['QA', '🔐 판매자', '실결제 주의']);
  await login(local, 'seller', '판매자 로그인');
  await addProfile(page, '관리자');
  await tagged(['QA', '🔐 관리자']);
  await login(local, 'admin', '관리자 로그인');
  await useEnv('운영(KR)');
  await tagged(['운영(KR)', '🔓 비로그인']);
  await page.getByText('운영 환경 · 실제 데이터 주의').waitFor();
  await pick('판매자');
  await tagged(['운영(KR)', '🔐 판매자', '실결제 주의']);
  await page.getByText("'판매자' 세션에 로그인이 필요합니다.").waitFor();
  await login(prod, 'seller', '판매자 로그인');
  assert.equal(files(), 3);
  await useEnv('QA');
  await tagged(['QA', '🔐 관리자']); // 환경마다 고른 세션을 기억한다
  await menu.open();
  await page.keyboard.press('ArrowUp');
  await tagged(['QA', '🔐 판매자', '실결제 주의']);
  await page.keyboard.press('ArrowDown');
  await tagged(['QA', '🔐 관리자']);
  await shot('11-session-menu');
  await t.themes('11-session-menu');
  await menu.close();
  ok('프로필 2개를 환경별로 로그인, 3태그 표시, 환경마다 고른 세션을 기억, 키보드로 전환');

  // 4. 한 실행에서 세션을 섞는다
  await editCase('TC-01', '비로그인');
  await editCase('TC-02', '판매자 — 실결제 주의');
  const row = (code) => page.getByRole('main').locator('section div', { has: page.getByRole('button', { name: `${code} 편집` }) }).last();
  await row('TC-01').getByText('🔓 비로그인').waitFor();
  await row('TC-02').getByText('🔐 판매자').waitFor();
  await page.getByRole('group', { name: '실행에 쓰는 세션' }).getByText('재스캔: 관리자 · 선택 실행: 비로그인 1개, 판매자 1개, 관리자 1개').waitFor();
  await shot('11b-session-workspace');
  const mixed = await run(1);
  assert.deepEqual(mixed.results.map((r) => [r.caseCode, r.status, r.session.name, r.session.memo]), [['TC-01', 'passed', '비로그인', ''], ['TC-02', 'passed', '판매자', '실결제 주의'], ['TC-03', 'passed', '관리자', '']]);
  assert.deepEqual(mixed.api, ['/api/orders guest', '/api/orders seller', '/api/orders admin'], '서버가 받은 쿠키가 케이스의 세션과 같아야 한다');
  await page.getByRole('button', { name: '통과 · 보기' }).nth(1).click();
  const head = page.getByRole('group', { name: '이 실행의 환경과 세션' });
  await head.waitFor();
  assert.deepEqual(await head.locator('.tag .truncate').allInnerTexts(), ['QA', '🔓 비로그인', '🔐 판매자', '실결제 주의', '🔐 관리자']);
  await noToast();
  await shot('11c-session-report');
  await t.themes('11c-session-report');
  await t.narrow('11d-session-report-narrow');
  ok('한 실행에서 비로그인(403 필수 통과) · 판매자 · 관리자(200): 서버가 받은 쿠키와 리포트 태그가 케이스마다 맞음');

  // 5. 같은 세션끼리 비교
  const baseline = (r) => qa(async (id) => (await window.qa.getComparison({ resultId: id, baselineRunId: null })).baseline?.runId ?? null, r.results.find((x) => x.caseCode === 'TC-03').id);
  await openSite();
  await pick('판매자');
  const asSeller = await run(1, [3]);
  assert.equal(await baseline(asSeller), null, '다른 세션의 결과와 비교하면 안 된다');
  await pick('관리자');
  const asAdmin = await run(1, [3]);
  assert.equal(await baseline(asAdmin), mixed.id);
  assert.equal(await baseline(mixed), null, '이 세션으로 처음 실행한 것이다');
  assert.equal(await qa(async (id) => (await window.qa.getComparison({ resultId: id, baselineRunId: null })).baseline?.runId ?? null, mixed.results[0].id), 1, '비로그인은 옮기기 전의 결과와 이어져야 한다');
  ok('회귀 비교는 같은 환경·세션끼리만, 옮기기 전의 비로그인 결과와는 이어짐');

  // 6. 쓸 수 없는 세션
  await editCase('TC-03', '관리자');
  await useEnv('운영(KR)');
  await page.getByText('선택 실행: 비로그인 1개, 판매자 1개, 관리자 1개 (⚠ 미로그인)').waitFor();
  await blocked(krEnv.id, '운영(KR)', "'관리자'", '로그인이 필요합니다', 'TC-03');
  await page.getByRole('button', { name: /선택 실행/ }).click();
  await page.getByRole('alert').getByText(/운영\(KR\) 환경의 '관리자' 세션에 로그인이 필요합니다/).waitFor();
  await noToast();
  await useEnv('QA');
  const seller = await profileNamed('판매자');
  const file = sessionFile(dataDir, 1, 'local', seller.key);
  const good = readFileSync(file, 'utf8');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(good), data: 'AAAA' }));
  await blocked(1, 'QA', "'판매자'", '복호화할 수 없습니다', 'TC-02');
  // 로그인한 지 8일이 지났고, 이전 버전에서 옮긴 지도 오래됐다.
  await t.close();
  writeFileSync(file, JSON.stringify({ ...JSON.parse(good), savedAt: Date.now() - 8 * 86_400_000 }));
  t.db((d) => d.prepare("UPDATE app_settings SET value = '0' WHERE key = 'sessionsSince'").run());
  page = await t.open();
  menu = sessionMenu(page);
  await openSite();
  await useEnv('QA');
  await blocked(1, 'QA', "'판매자'", '보관 기한이 지났습니다', 'TC-02');
  await menu.open();
  await menu.box.getByText('⌛ 만료').waitFor();
  await shot('11e-session-expired');
  await menu.close();
  await nav('설정');
  await page.getByLabel('세션 자동 만료 기한').selectOption('30');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await page.getByText('설정을 이 PC에 저장했습니다.').waitFor();
  assert.equal((await run(1)).status, 'done', '기한을 늘리면 다시 쓸 수 있어야 한다');
  ok('미로그인 · 손상 · 만료: 환경·세션·케이스를 알리고 전체 차단, 기한을 늘리면 다시 사용');

  // 7. 프로필 삭제
  await openSite();
  await editCase('TC-02', '현재 선택된 세션 사용');
  await menu.open();
  await page.getByRole('button', { name: '관리자 편집' }).click();
  await page.getByRole('button', { name: '세션 프로필 삭제' }).click();
  await page.getByText('이 세션을 쓰는 케이스가 1개 있습니다.').waitFor();
  await page.getByRole('button', { name: '정말 삭제' }).click();
  await row('TC-03').getByText('⚠ 삭제된 세션').waitFor();
  await tagged(['QA', '⚠ 삭제된 세션']);
  // 고른 세션이 삭제된 것과 케이스에 지정한 세션이 삭제된 것을 합쳐 센다.
  const plan = await page.getByRole('group', { name: '실행에 쓰는 세션' }).innerText();
  assert.ok(plan.endsWith('선택 실행: 비로그인 1개, 삭제된 세션 2개 (⚠ 다시 골라야 함)'), plan);
  await blocked(1, '삭제된 세션', 'TC-03');
  await qa(() => window.qa.saveProfile({ siteId: 1, name: '관리자', memo: '' }));
  await blocked(1, '삭제된 세션', 'TC-03');
  if (await menu.box.isVisible()) await menu.close();
  await pick('판매자');
  await editCase('TC-02', '판매자 — 실결제 주의');
  await editCase('TC-03', '현재 선택된 세션 사용');
  assert.equal((await run(1)).results.at(-1).session.name, '판매자');
  ok('프로필 삭제: 쓰는 케이스 수를 알리고, 같은 이름을 새로 만들어도 다시 고를 때까지 차단');

  // 8. 주소가 바뀌면 그 환경의 세션만 지운다
  await openSite();
  const moved = new URL(url);
  moved.hostname = 'localhost';
  const editUrl = async (value) => {
    await page.getByRole('button', { name: '환경 편집' }).click();
    await page.getByLabel('환경 1 URL').fill(value);
    await page.getByRole('dialog').getByRole('button', { name: '저장' }).click();
  };
  const sessionOf = async (name) => (await envNamed(name)).sessions[0].status;
  await editUrl(moved.href);
  await page.getByRole('list', { name: '지워지는 로그인 세션' }).getByText('QA · 주소 변경 · 판매자').waitFor();
  assert.deepEqual([await sessionOf('QA'), (await envNamed('QA')).url], ['ready', qaEnv.url], '확인하기 전에는 아무것도 바뀌지 않아야 한다');
  await shot('11f-session-drops');
  await page.getByRole('button', { name: '세션을 지우고 저장' }).click();
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  assert.deepEqual([await sessionOf('QA'), await sessionOf('운영(KR)'), files()], ['none', 'ready', 1]);
  ok('호스트를 바꾸면 저장하기 전에 지워질 세션을 알리고, 확인하면 그 환경의 세션만 삭제');

  // 9. 모든 세션 삭제
  const stray = join(dataDir, 'sessions/999/local/storageState.json');
  mkdirSync(dirname(stray), { recursive: true });
  writeFileSync(stray, '{}');
  await nav('설정');
  await page.getByRole('button', { name: '저장된 모든 세션 삭제' }).click();
  const confirm = page.getByRole('dialog', { name: '저장된 모든 세션 삭제' });
  await confirm.getByText('2개', { exact: true }).waitFor();
  await shot('11g-session-clear-all');
  await confirm.getByRole('button', { name: '모두 삭제' }).click();
  await page.getByText('저장된 모든 로그인 세션을 삭제했습니다.').waitFor();
  const after = await state();
  assert.deepEqual([files(), after.profiles.map((p) => p.name), after.profiles[0].caseCount], [0, ['판매자', '관리자'], 1], '프로필과 케이스의 지정은 남아야 한다');
  await t.close();
  assert.deepEqual(plainFiles(dataDir, Object.values(SID)), []);
  ok('모든 세션 삭제: 등록되지 않은 사이트의 파일까지 삭제, 프로필과 지정은 유지. 데이터 폴더에 평문 쿠키 없음');
}));

flows.push(e2e({ name: 'session-profiles', label: '스캔', calm: true }, async (t) => {
  const { ok, qa, nav } = t;
  /** 둘째 페이지는 hold가 끝날 때까지 답하지 않는다. */
  const site = { login: false, hold: null, requests: [] };
  const url = await t.serve(async (req, res) => {
    site.requests.push(`${req.url} ${roleOf(req)}`);
    if (req.url === '/next') await site.hold;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...(site.login ? { 'set-cookie': `sid=${SID.seller}; Path=/; HttpOnly; Max-Age=864000` } : {}) });
    res.end('<!doctype html><html lang="ko"><title>가게</title><link rel="icon" href="data:,"><h1>가게</h1><a href="/next">다음</a></html>');
  });
  t.db((d) => seed(d, url));
  let page = await t.open();
  await nav(/내 가게/);
  await addProfile(page, '판매자');
  site.login = true;
  await page.getByRole('button', { name: '판매자 로그인', exact: true }).click();
  await poll(() => site.requests.length > 0, '로그인 창이 사이트를 열지 않았다');
  await page.waitForTimeout(500);
  site.login = false;
  await page.getByRole('button', { name: '로그인 완료 · 저장' }).click();
  await page.locator('main .badge', { hasText: '🔐 저장됨' }).waitFor();
  const clearAll = () => page.getByRole('button', { name: '저장된 모든 세션 삭제' });
  /** 스캔이 둘째 페이지에서 멈춘 동안 during을 부르고, 그동안 서버가 받은 역할을 돌려준다. */
  const scanning = async (start, during, finish) => {
    let release;
    site.hold = new Promise((r) => { release = r; });
    t.defer(() => release());
    site.requests.length = 0;
    await start();
    await poll(() => site.requests.some((r) => r.startsWith('/next')), '스캔이 둘째 페이지까지 가지 않았다');
    await during();
    await finish?.();
    release();
    await poll(async () => !(await qa(() => window.qa.getState())).scanning, '스캔이 끝나지 않았다');
    return [...new Set(site.requests.map((r) => r.split(' ')[1]))];
  };
  const locked = async () => {
    await nav('설정');
    assert.ok(await clearAll().isDisabled(), '스캔하는 동안에는 모든 세션을 지울 수 없어야 한다');
  };
  const unlocked = async () => {
    await nav('설정');
    await poll(() => clearAll().isEnabled(), '스캔이 끝나면 다시 지울 수 있어야 한다', 10_000);
  };
  const viaUrl = async () => {
    await nav(/새 URL 추가/);
    await page.getByLabel('사이트 URL').fill(url);
    await page.getByRole('button', { name: 'URL 스캔 & 시작' }).click();
  };
  assert.deepEqual(await scanning(viaUrl, () => page.getByRole('main').getByText('🔐 판매자').waitFor()), ['seller'], '같은 주소면 저장한 세션을 써야 한다');

  // 같은 세션을 https에 로그인한 것으로 바꾼다. 이 서버는 http뿐이라 http 주소로만 스캔한다.
  await t.close();
  t.db((d) => d.prepare('UPDATE site_environments SET base_url = ?, production = 1').run(url.replace('http:', 'https:')));
  page = await t.open();
  const roles = await scanning(viaUrl, async () => {
    await page.getByText('스캔에 쓰는 세션').waitFor();
    await page.getByRole('main').getByText('🔓 비로그인').waitFor();
    await t.shot('11h-session-scan-guest');
  });
  assert.deepEqual(roles, ['guest'], 'https에 로그인한 쿠키를 http로 보내면 안 된다');
  await page.getByRole('heading', { name: '내 가게' }).waitFor();
  ok('https에 로그인한 세션은 http 스캔에 쓰지 않음: 서버가 받은 쿠키 없음, 화면에 비로그인, 같은 사이트로 이어짐');

  await scanning(viaUrl, locked);
  await page.getByRole('heading', { name: '내 가게' }).waitFor();
  await unlocked();
  // 재스캔이 실패해도 잠긴 채로 남지 않는다.
  await t.close();
  t.db((d) => d.prepare('UPDATE site_environments SET base_url = ?').run(url));
  page = await t.open();
  await nav(/내 가게/);
  await scanning(() => page.getByRole('button', { name: /URL 재스캔/ }).click(), locked, () => qa(() => window.qa.cancelScan()));
  await unlocked();
  ok('스캔하는 동안 모든 세션 삭제가 잠기고, 끝나거나 취소되면 다시 풀림');
}));

flows.push(e2e({ name: 'session-profiles', label: '화면', calm: true, missingShots: true }, async (t) => {
  const { ok, qa, nav, dataDir } = t;
  const url = await t.serve(shop(newSite()));
  t.db((d) => seed(d, url));
  const page = await t.open();
  const menu = sessionMenu(page);
  const long = (n, end) => `${'아주긴이름'.repeat(20).slice(0, n - end.length)}${end}`;
  // 환경 12개, 이름 40자, 메모 80자. 저장된 세션은 열 수 없는 파일로 둔다.
  await qa(async ([base, names, memo]) => {
    const [site] = (await window.qa.getState()).sites;
    const envs = names.map((name, i) => ({ ...(i ? {} : { key: site.envs[0].key }), name, url: i ? `http://very-long-subdomain-name-${i}.example-shop.test/path/to/app` : base, production: i % 2 === 1 }));
    await window.qa.updateSite({ siteId: 1, name: site.name, envs, confirmed: [] });
    const { key } = await window.qa.saveProfile({ siteId: 1, name: names[0], memo, useIn: site.envs[0].id });
    for (const name of names.slice(1, 6)) await window.qa.saveProfile({ siteId: 1, name, memo });
    await window.qa.updateCase({ caseId: 2, title: '판매자에게 주문이 보인다', steps: '', expected: '', path: '/orders', sessionKey: key });
    return key;
  }, [url, Array.from({ length: 12 }, (_, i) => long(40, String(i + 10))), long(80, '끝')]);
  const site = await qa(async () => (await window.qa.getState()).sites[0]);
  assert.deepEqual([site.envs.length, [...site.envs[0].name].length, [...site.profiles[0].memo].length], [12, 40, 80]);
  site.envs.slice(0, 3).forEach((e, i) => {
    const file = sessionFile(dataDir, 1, e.key, site.profiles[i].key);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, i === 1 ? '{"version":99}' : '깨진 파일');
  });
  /** 떠 있는 창이 화면 안에 있고 그 안에서 가로로 넘치지 않는지 */
  const fits = async (what) => assert.deepEqual(await qa(() => [...document.querySelectorAll('[role=dialog], [role=dialog] *')].filter((e) => {
    const r = e.getBoundingClientRect();
    if (!r.width || e.closest('.sr-only, .truncate, input, select')) return false;
    return e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline' || r.left < -1 || r.right > innerWidth + 1 || (e.role === 'dialog' && (r.top < -1 || r.bottom > innerHeight + 1));
  }).map((e) => `${e.tagName} ${e.textContent.slice(0, 40)}`)), [], `${what}이 최소 창에서 넘치지 않아야 한다`);
  /** 화면마다 스크롤은 본문 하나에만 있고, 위쪽 막대의 앱 이름이 꺾이지 않는지 */
  const steady = async () => assert.deepEqual(await qa(() => [document.documentElement.scrollHeight - innerHeight, document.querySelector('header > div').offsetHeight < 30]), [0, true], '바깥 스크롤이나 꺾인 머리글이 없어야 한다');

  await nav(/통합 대시보드/);
  await page.getByText('⚠ 세션 손상 2개').waitFor();
  await t.themes('12-session-dashboard');
  await t.narrow('12b-session-dashboard-narrow', steady);
  await nav(/내 가게/);
  await page.locator('main .badge', { hasText: '⚠ 세션 손상' }).waitFor();
  await t.themes('12c-session-workspace');
  await t.narrow('12d-session-workspace-narrow', async () => {
    await steady();
    await menu.open();
    await fits('세션 선택 창');
    await t.shot('12e-session-menu-narrow');
    await page.getByRole('button', { name: `${site.profiles[0].name} 편집` }).click();
    await fits('세션 편집 창');
    await t.shot('12f-session-form-narrow');
    await page.getByRole('dialog', { name: '세션 편집' }).getByRole('button', { name: '취소' }).click();
    await menu.close();
    await page.getByRole('button', { name: '환경 편집' }).click();
    await fits('환경 편집 창');
    await t.shot('12g-session-envs-narrow');
    await page.getByRole('dialog').getByRole('button', { name: '취소' }).click();
    await page.getByRole('button', { name: 'TC-02 편집' }).click();
    await fits('케이스 편집 창');
    await t.shot('12h-session-case-narrow');
    await page.getByRole('dialog').getByRole('button', { name: '취소' }).click();
  });
  await page.getByRole('button', { name: 'TC-02 편집' }).click();
  await t.themes('12i-session-case');
  await page.getByRole('dialog').getByRole('button', { name: '취소' }).click();
  await nav('설정');
  await page.getByRole('button', { name: '저장된 모든 세션 삭제' }).scrollIntoViewIfNeeded();
  await t.themes('12j-session-settings');
  await t.narrow('12k-session-settings-narrow', steady);
  await nav(/최근 실행 리포트/);
  await t.narrow('12l-session-report-narrow', steady);
  ok('환경 12개 · 이름 40자 · 메모 80자: 대시보드·워크스페이스·창 4종·설정·리포트가 최소 창에서 넘치지 않음');
}));

if ((await Promise.all(flows)).every(Boolean)) console.log('세션 프로필 E2E 통과');
