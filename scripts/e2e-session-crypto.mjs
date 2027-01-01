// 로그인 세션의 암호화 보관을 실제 Electron 앱과 OS 암호화로 확인한다: 로그인 → 암호화 파일만 남음 → 재기동 뒤 실행 → 손상 표시와 차단 → 삭제·재로그인으로 복구 → 다른 PC로 복사 → 이전 버전의 평문 옮기기.
// 가짜 쿠키를 주는 이 파일의 작은 사이트와 모의 LLM만 쓰고, 임시 데이터 폴더를 지우고 끝난다. 로그인 창이 잠깐 뜬다.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { startMockLlm } from '../fixtures/mock-llm.mjs';
import { addProfile, browserPids, e2e, KEY, loadSchema, plainFiles, poll } from './e2e-helpers.mjs';

// 로그인 화면이 줄 때 말고는 요청의 쿠키 헤더에만 나타나는 값이다. 디스크에서 나오면 세션이 샌 것이다.
const COOKIE = `ck-${randomBytes(12).toString('hex')}`;
const TOKEN = `tk-${randomBytes(12).toString('hex')}`;
const SECRETS = [COOKIE, TOKEN];
/** 흐름마다 따로 만드는 사이트. login이 true인 동안 첫 화면을 열면 로그인된다. 사람의 로그인을 대신한다. */
const newSite = () => ({ login: false, requests: [], /** 끝날 때까지 응답을 미룬다 */ hold: null });
const shop = (site) => async (req, res) => {
  const signed = (req.headers.cookie ?? '').includes(`sid=${COOKIE}`);
  site.requests.push(`${req.url} ${signed}`);
  const login = req.url === '/' && site.login;
  await site.hold;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...(login ? { 'set-cookie': `sid=${COOKIE}; Path=/; HttpOnly; Max-Age=86400` } : {}) });
  const page = (title, script) => `<!doctype html><html lang="ko"><title>${title}</title><link rel="icon" href="data:,"><h1>${title}</h1><script>${script}</script></html>`;
  if (login) return res.end(page('로그인됨', `localStorage.setItem('tok', '${TOKEN}')`));
  // 쿠키와 localStorage가 모두 있어야 내 정보가 보인다.
  res.end(signed ? page('확인 중', `document.querySelector('h1').textContent = localStorage.getItem('tok')?.length === ${TOKEN.length} ? '내 정보' : '토큰 없음'`) : page('로그인이 필요합니다', ''));
};

const ENC = 'storageState.enc';
const PLAIN = 'storageState.json';
const DAMAGED = '저장된 로그인 세션을 복호화할 수 없습니다. 세션을 삭제하거나 다시 로그인해 주세요.';
const put = (file, content, at) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content); if (at) utimesSync(file, at, at); };

/**
 * 앱의 [로그인 완료 · 저장]을 누르지 않고 로그인 창을 끝낸다. 앱의 임시 폴더를 tmp로 두어, 이 앱이 띄운 브라우저만 찾는다.
 * Windows에서는 사용자처럼 창을 닫는다. macOS와 Linux에서는 창 닫기가 아니라 SIGTERM으로 브라우저를 종료한다. 둘 다 저장하지 않아야 한다.
 */
function endLogin(tmp) {
  if (process.platform !== 'win32') {
    const ps = spawnSync('ps', ['-e', '-ww', '-o', 'pid=', '-o', 'args='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    assert.equal(ps.status, 0, `프로세스 목록을 읽지 못했다: ${ps.error?.message ?? ps.stderr}`);
    const pids = browserPids(ps.stdout, tmp);
    assert.equal(pids.length, 1, `로그인 브라우저 하나를 찾아야 한다: ${pids.length}개`);
    process.kill(pids[0], 'SIGTERM');
    return;
  }
  const script = `$n = 0; Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:QA_TMP) -and $_.CommandLine.Contains('playwright_chromiumdev_profile') -and $_.CommandLine -notmatch '--type=' -and $_.Name -in 'chrome.exe','msedge.exe' } | ForEach-Object { if ((Get-Process -Id $_.ProcessId).CloseMainWindow()) { $n++ } }; $n`;
  const r = spawnSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', env: { ...process.env, QA_TMP: tmp } });
  assert.equal(r.stdout.trim(), '1', `로그인 창 하나를 닫아야 한다: ${r.stdout}${r.stderr}`);
}

/** 사이트 하나와 로그인이 필요한 케이스 하나를 만들고, 두 흐름이 함께 쓰는 조작을 돌려준다. */
async function prepare(t) {
  const { qa, nav, dataDir } = t;
  const site = newSite();
  const url = await t.serve(shop(site));
  const prodUrl = await t.serve(shop(site));
  const llm = t.use(await startMockLlm());
  await t.open();
  /** 세션 폴더의 이름. 이전 버전에서 옮긴 데이터의 값이고, 새로 만든 환경과 프로필은 앱이 지은 키를 쓴다. */
  const keys = { env: 'local', profile: 'default' };
  const session = (env = keys.env, dir = dataDir) => join(dir, 'sessions/1', env, keys.profile);
  /** 환경마다 세션이 하나이던 때의 폴더 */
  const legacy = (env, dir = dataDir) => join(dir, 'sessions/1', env);
  const files = (env, dir) => (existsSync(session(env, dir)) ? readdirSync(session(env, dir)).sort() : []);
  const openSite = () => nav(/내 가게/);
  const envs = () => qa(async () => (await window.qa.getState()).sites[0].envs);
  const envOf = async (key) => (await envs()).find((e) => e.key === key);
  /** 위쪽 막대의 상태나 세션 태그. 세션 선택 창에도 같은 말이 있다. */
  const badge = (text) => t.page.locator('main .badge, main .tag .truncate').filter({ hasText: new RegExp(`^${text}$`) }).first().waitFor();

  await qa(async ([base, prod, api, key]) => {
    const { settings } = await window.qa.getState();
    await window.qa.saveSettings({ ...settings, connection: 'api', provider: 'openai', openaiBaseUrl: api, headed: false, models: { ...settings.models, openai: { run: 'mock-model', draft: 'mock-draft' } } });
    await window.qa.setApiKey({ provider: 'openai', key });
    await window.qa.createSite({ name: '내 가게', envs: [{ name: 'Local', url: base, production: false }, { name: 'Prod', url: prod, production: true }] });
    const [{ id }] = (await window.qa.getState()).sites;
    await window.qa.addCase({ siteId: id, suiteId: null, title: '내 정보가 보인다' });
    const [c] = (await window.qa.getSite({ siteId: id })).suites[0].cases;
    await window.qa.updateCase({ caseId: c.id, title: c.title, steps: '', expected: '', path: '/mypage' });
  }, [url, prodUrl, llm.url, KEY]);
  const envId = (await envs())[0].id;
  const start = (env = envId) => qa(([e]) => window.qa.startRun({ siteId: 1, envId: e, caseIds: [1], viewports: ['pc'], headed: false }).then((r) => r.runId, (x) => x.message), [env]);
  const run = async (env) => { const id = await start(env); assert.equal(typeof id, 'number', String(id)); await t.ended(id); return qa(async (i) => (await window.qa.getRun({ runId: i })).results[0].status, id); };
  const runs = () => qa(async () => (await window.qa.listRuns()).length);
  /** 막힌 실행·스캔·일괄 실행이 이유만 알리고, 사이트에 요청하지도 기록을 만들지도 않는지 */
  const blocked = async (what, env = envId, base = url, why = DAMAGED) => {
    const before = [site.requests.length, await runs()];
    const errors = [await start(env), await qa((u) => window.qa.scan({ url: u, include: [], exclude: [] }).then(() => '스캔됨', (e) => e.message), base)];
    for (const e of errors) assert.ok(String(e).includes(why), `${what}: ${e}`);
    await t.page.waitForTimeout(1500);
    assert.deepEqual([site.requests.length, await runs()], before, `${what}: 비로그인으로 진행하면 안 된다`);
  };

  /** 새 userData에 DB만 옮기고 세션을 넣는다. 암호화 키(Local State)는 옮기지 않는다. */
  const movedTo = (name, fill) => { const dir = join(t.tmp, name); mkdirSync(dir); copyFileSync(join(dataDir, 'qa-pilot.sqlite'), join(dir, 'qa-pilot.sqlite')); fill(dir); return dir; };
  /** 설정과 API Key만 남기고 DB를 v0.2 B-6까지의 구조(v5)로 바꾼다. 앱을 닫은 뒤에 부른다. */
  const toV5 = (dir = dataDir) => {
    const settings = t.db((d) => d.prepare("SELECT key, value FROM app_settings WHERE key <> 'sessionsSince'").all(), dir);
    for (const end of ['', '-wal', '-shm']) rmSync(join(dir, `qa-pilot.sqlite${end}`), { force: true });
    t.db((d) => {
      loadSchema(d, 'v0.1', 'v0.2-a1', 'v0.2-a2', 'v0.2-a3', 'v0.2-b5');
      d.exec(`INSERT INTO sites (id, name, created_at) VALUES (1, '내 가게', 1); INSERT INTO test_suites (id, site_id, name, sort) VALUES (1, 1, '기본', 1);
        INSERT INTO test_cases (id, suite_id, code, title, path, sort) VALUES (1, 1, 'TC-01', '내 정보가 보인다', '/mypage', 1)`);
      const env = d.prepare('INSERT INTO site_environments (id, site_id, kind, base_url, host) VALUES (?, 1, ?, ?, ?)');
      for (const [id, kind, base] of [[1, 'local', url], [2, 'prod', prodUrl]]) env.run(id, kind, base, new URL(base).host);
      for (const { key, value } of settings) d.prepare('INSERT INTO app_settings VALUES (?, ?)').run(key, value);
    }, dir);
  };
  return { site, url, prodUrl, envId, keys, session, legacy, files, openSite, envs, envOf, badge, start, run, runs, blocked, movedTo, toV5 };
}

const flows = [];
flows.push(e2e({ name: 'session-crypto', label: '로그인' }, async (t) => {
  const { ok, qa, nav, shot, dataDir } = t;
  const { site, url, envId, keys, session, files, openSite, envs, badge, start, run, runs, blocked, movedTo } = await prepare(t);
  let { page } = t;
  const noToast = () => page.getByRole('alert').waitFor({ state: 'detached' });
  await openSite();
  await page.getByLabel('환경', { exact: true }).selectOption(String(envId));
  const menu = async () => { const d = page.getByRole('dialog', { name: '세션 선택' }); if (!(await d.isVisible())) await page.getByRole('button', { name: /^세션 선택:/ }).click(); await d.waitFor(); };
  const closeMenu = async () => { await page.keyboard.press('Escape'); await page.getByRole('dialog', { name: '세션 선택' }).waitFor({ state: 'detached' }); };
  const clear = () => page.getByRole('button', { name: '회원 로그인 삭제' });
  /** [로그인 삭제]가 눌리지 않고, 흐려져서 그렇게 보이는지 */
  const clearOff = async (why) => { await menu(); assert.ok(await clear().isDisabled(), `${why}에는 세션을 지울 수 없어야 한다`); assert.ok(Number(await clear().evaluate((e) => getComputedStyle(e).opacity)) < 1, `${why}에는 버튼이 비활성으로 보여야 한다`); };
  /** 화면의 버튼으로 로그인 창을 열고 저장한다. */
  const login = async (button) => {
    await openSite(); // 통과하지 못한 실행이 끝나면 리포트로 옮겨진다
    site.login = true;
    const before = site.requests.length;
    await menu();
    await page.getByRole('button', { name: `회원 ${button}`, exact: true }).click();
    await page.getByText('로그인 창이 열려 있습니다.').waitFor();
    await poll(() => site.requests.length > before, '로그인 창이 사이트를 열지 않았다');
    await page.waitForTimeout(500);
    site.login = false;
    await page.getByRole('button', { name: '로그인 완료 · 저장' }).click();
    await page.getByText('로그인 창이 열려 있습니다.').waitFor({ state: 'detached' });
    await badge('🔐 저장됨');
  };
  // 1. 로그인과 저장
  assert.equal(await run(), 'blocked', '세션을 고르지 않은 환경은 비로그인으로 실행한다');
  await openSite();
  await addProfile(page, '회원');
  const [env] = await envs();
  Object.assign(keys, { env: env.key, profile: env.sessionKey });
  const saved = async () => (await envs())[0].sessions[0];
  assert.match(await start(), /'회원' 세션에 로그인이 필요합니다/);
  await login('로그인');
  assert.deepEqual(files(), [ENC]);
  await menu();
  assert.ok(await clear().isEnabled());
  await closeMenu();
  let release;
  site.hold = new Promise((r) => { release = r; });
  const running = run();
  running.catch(() => {}); // 아래에서 먼저 실패해도 정리를 마치게 한다
  try {
    await page.getByRole('button', { name: /선택 실행/, disabled: true }).waitFor();
    await clearOff('실행 중');
    await shot('10i-session-ready-running');
    await t.themes('session-running');
  } finally {
    site.hold = null;
    release();
  }
  assert.equal(await running, 'passed');
  await poll(() => clear().isEnabled(), '실행이 끝나면 다시 지울 수 있어야 한다');
  await closeMenu();
  const { at } = await saved();
  const seen = await qa(async () => JSON.stringify([await window.qa.getState(), await window.qa.getSite({ siteId: 1 }), await window.qa.listRuns()]));
  for (const s of [...SECRETS, '"sid"', '"tok"']) assert.ok(!seen.includes(s), 'renderer로 세션 내용이 가면 안 된다');
  await t.close();
  assert.deepEqual(plainFiles(dataDir, SECRETS), []);
  ok('로그인 → 암호화 파일만 저장, userData 전체에 평문·base64·UTF-16 쿠키와 토큰 없음, renderer로 넘기지 않음');

  page = await t.open();
  await openSite();
  await badge('🔐 저장됨');
  assert.equal((await saved()).at, at);
  const from = site.requests.length;
  assert.equal(await run(), 'passed');
  assert.ok(site.requests.slice(from).includes('/mypage true'));
  ok('재기동한 뒤에도 로그인이 필요한 화면 통과');

  // 2. 손상
  const good = readFileSync(join(session(), ENC));
  const broken = JSON.parse(good);
  const bytes = Buffer.from(broken.data, 'base64');
  bytes[bytes.length - 1] ^= 1;
  const damage = () => writeFileSync(join(session(), ENC), JSON.stringify({ ...broken, data: bytes.toString('base64') }));
  await t.close();
  damage();
  page = await t.open();
  const card = page.getByRole('article', { name: '내 가게' });
  await card.getByText('⚠ 세션 손상').waitFor();
  await shot('10-session-damaged-dashboard');
  await t.themes('session-dashboard');
  await t.narrow('10b-session-damaged-dashboard-narrow');
  await openSite();
  await badge('⚠ 세션 손상');
  await menu();
  await page.getByRole('button', { name: '회원 다시 로그인' }).waitFor();
  await shot('10c-session-damaged');
  await t.themes('session-workspace');
  await t.narrow('10d-session-damaged-narrow');
  await closeMenu();
  await blocked('손상된 세션');
  const batch = [site.requests.length, await runs()];
  assert.match(await qa(() => window.qa.startBatch().then(() => '시작됨', (e) => e.message)), /내 가게: Local 환경의 '회원' 세션을 쓸 수 없습니다\. 저장된 로그인 세션을 복호화할 수 없습니다/);
  assert.deepEqual([site.requests.length, await runs()], batch);
  await page.getByRole('button', { name: /선택 실행/ }).click();
  await page.getByRole('alert').getByText(DAMAGED).waitFor();
  assert.deepEqual(files(), [ENC], '손상된 파일을 스스로 지우면 안 된다');
  await noToast();
  await menu();
  await clear().click();
  await badge('미로그인');
  assert.deepEqual(files(), []);
  await noToast();
  await blocked('지운 세션', envId, url, '로그인이 필요합니다');
  await menu();
  await page.getByLabel('비로그인 세션 사용').check();
  await badge('🔓 비로그인');
  await closeMenu();
  assert.equal(await run(), 'blocked', '비로그인을 직접 고르면 비로그인으로 실행된다');
  await openSite();
  await menu();
  await page.getByLabel('회원 세션 사용').check();
  await badge('미로그인');
  ok('손상된 세션: 앱은 열리고 배지로 표시, 실행·스캔·일괄 실행은 요청과 기록 없이 차단, [로그인 삭제]로 복구. 지운 뒤에도 비로그인을 직접 골라야 비로그인으로 실행');

  mkdirSync(session(), { recursive: true });
  damage();
  // 로그인하지 않고 창만 닫으면 읽지 못한 파일과 차단이 그대로여야 한다.
  const closeWithoutLogin = async (button, notice, state, during) => {
    const before = readFileSync(join(session(), ENC));
    const visits = site.requests.length;
    await menu();
    await page.getByRole('button', { name: `회원 ${button}`, exact: true }).click();
    await page.getByText(notice).waitFor();
    await page.getByText('완료를 누르지 않고 창을 닫으면 저장하지 않으며').waitFor();
    await poll(() => site.requests.length > visits, '로그인 창이 사이트를 열지 않았다');
    await page.waitForTimeout(500);
    await during?.();
    endLogin(t.tmp);
    await page.getByText('로그인 창이 열려 있습니다.').waitFor({ state: 'detached' });
    assert.ok(readFileSync(join(session(), ENC)).equals(before), '창만 닫았는데 세션 파일이 바뀌었다');
    await page.getByText('로그인 창이 닫혀 저장하지 않았습니다.').waitFor();
    await badge(state);
  };
  await openSite();
  await badge('⚠ 세션 손상');
  await closeWithoutLogin('다시 로그인', '손상된 기존 세션을 새 로그인으로 바꿉니다.', '⚠ 세션 손상');
  await blocked('창만 닫은 뒤');
  await noToast();
  // 지금 열 수 없을 뿐인 파일은 손상과 다르게 알리고, 지우라고 하지 않는다.
  const later = JSON.stringify({ version: 99 });
  writeFileSync(join(session(), ENC), later);
  await nav(/통합 대시보드/);
  await card.getByText('⚠ 확인 불가').waitFor();
  await openSite();
  await badge('⚠ 확인 불가');
  await menu();
  assert.equal(await clear().count(), 0, '정상일 수 있는 세션을 바로 지우는 버튼이 없어야 한다');
  await blocked('확인할 수 없는 세션', envId, url, '저장된 세션은 지우지 않았습니다.');
  assert.equal(readFileSync(join(session(), ENC), 'utf8'), later);
  await noToast();
  await shot('10e-session-unavailable');
  await t.themes('session-unavailable');
  await t.narrow('10f-session-unavailable-narrow');
  await closeMenu();
  await closeWithoutLogin('새로 로그인', '기존 세션을 읽지 못해 빈 창으로 열었습니다.', '⚠ 확인 불가', async () => {
    await shot('10g-session-replace');
    await t.themes('session-replace');
    await t.narrow('10h-session-replace-narrow');
  });
  await blocked('창만 닫은 뒤', envId, url, '저장된 세션은 지우지 않았습니다.');
  await noToast();
  ok('읽지 못한 세션에서 로그인 창만 닫으면 파일이 바이트까지 그대로이고 실행도 계속 막힘');
  damage();
  await nav(/통합 대시보드/);
  await openSite();
  await badge('⚠ 세션 손상');
  await login('다시 로그인');
  assert.deepEqual(files(), [ENC]);
  assert.equal(await run(), 'passed');
  ok('앱을 켜 둔 채 손상돼도 알아채고, 확인할 수 없는 세션과 구분하며, [다시 로그인]으로 복구');

  // 3. 로그인 취소는 기존 세션을 건드리지 않는다
  const kept = readFileSync(join(session(), ENC));
  await menu();
  await page.getByRole('button', { name: '회원 세션 갱신' }).click();
  await page.getByText('로그인 창이 열려 있습니다.').waitFor();
  await page.waitForTimeout(500);
  await clearOff('로그인 중');
  await shot('10j-session-ready-login');
  await t.themes('session-login');
  await closeMenu();
  await page.getByRole('button', { name: '취소' }).click();
  await page.getByText('로그인 세션을 저장하지 않았습니다.').waitFor();
  assert.deepEqual(readFileSync(join(session(), ENC)), kept);
  await t.close();
  ok('로그인을 취소하면 기존 세션 그대로');

  // 4. 다른 PC: 암호화 키(Local State)는 없고 DB와 세션만 있다. macOS와 Linux의 키는 userData가 아니라 OS의 키체인·키링에 있어 폴더를 옮기는 것으로는 흉내 낼 수 없다.
  if (process.platform !== 'win32') return console.log('  - [로그인] 다른 PC로 옮긴 세션: Windows에서만 확인하므로 건너뜀');
  await t.open({ dataDir: movedTo('other-pc', (dir) => put(join(session(undefined, dir), ENC), kept)) });
  page = t.page;
  await openSite();
  await badge('⚠ 세션 손상');
  await blocked('다른 PC의 세션');
  await t.close();
  ok('다른 PC로 옮긴 세션은 열리지 않고 손상으로 표시');
}));

flows.push(e2e({ name: 'session-crypto', label: '이전 버전' }, async (t) => {
  const { ok, qa, dataDir } = t;
  const { url, prodUrl, session, legacy, files, openSite, envOf, badge, run, blocked, movedTo, toV5 } = await prepare(t);
  // 키가 디스크에 저장되도록 정상 종료한다.
  await t.close();
  toV5();

  // 5. 이전 버전의 평문. 원래 쓰던 userData에는 키가 이미 있어 바로 지운다.
  const old = new Date('2026-03-04T05:06:07.000Z');
  const state = (base) => JSON.stringify({ cookies: [{ name: 'sid', value: COOKIE, domain: '127.0.0.1', path: '/', expires: Date.now() / 1000 + 86400, httpOnly: true, secure: false, sameSite: 'Lax' }], origins: [{ origin: new URL(base).origin, localStorage: [{ name: 'tok', value: TOKEN }] }] });
  put(join(legacy('local'), PLAIN), state(url), old);
  put(join(legacy('prod'), PLAIN), `${state(prodUrl)}깨짐`, old);
  assert.equal(plainFiles(dataDir, SECRETS).length, 2, '검사가 평문을 찾을 수 있어야 한다');
  const page = await t.open();
  await poll(() => files().join() === ENC, '평문을 암호화 파일로 옮기지 않았다', 10_000);
  await openSite();
  await badge('⚠ 세션 손상'); // 처음 고른 환경은 깨진 평문을 둔 Prod다
  await page.getByLabel('환경', { exact: true }).selectOption({ index: 1 });
  await badge('🔐 저장됨');
  const { sessions: [moved] } = await envOf('local');
  assert.deepEqual([moved.status, moved.at], ['ready', old.getTime()], '로그인한 시각을 유지해야 한다');
  assert.equal(await run(), 'passed');
  const prod = await envOf('prod');
  assert.equal(prod.sessions[0].status, 'damaged');
  assert.deepEqual(files('prod'), [PLAIN], '깨진 평문을 스스로 지우면 안 된다');
  await blocked('깨진 평문', prod.id, prodUrl);
  await qa((e) => window.qa.clearSession({ envId: e, profileKey: 'default' }), prod.id);
  assert.deepEqual(files('prod'), []);
  await t.close();
  assert.deepEqual(plainFiles(dataDir, SECRETS), []);
  ok('이전 버전의 평문: 켜면 암호화 파일로 바뀌고 평문은 사라지며 로그인 시각 유지. 깨진 평문은 남기고 차단');

  // 이전 버전이 암호화해 둔 파일은 열지 않고 그대로 새 폴더로 옮긴다.
  const kept = readFileSync(join(session(), ENC));
  renameSync(join(session(), ENC), join(legacy('local'), ENC));
  toV5();
  await t.open();
  await poll(() => files().join() === ENC, '암호화 파일을 옮기지 않았다', 10_000);
  assert.ok(readFileSync(join(session(), ENC)).equals(kept) && !existsSync(join(legacy('local'), ENC)));
  assert.equal(await run(), 'passed');
  await t.close();
  ok('이전 버전의 암호화 파일: 바이트까지 그대로 새 폴더로 옮겨지고 로그인 유지');

  // 6. 키도 새로 만드는 userData. 키가 디스크에 저장된 뒤에만 평문을 지운다.
  const fresh = movedTo('fresh', (dir) => { toV5(dir); put(join(legacy('local', dir), PLAIN), state(url), old); });
  await t.open({ dataDir: fresh });
  await poll(() => files('local', fresh).includes(ENC), '평문을 옮기지 않았다', 10_000);
  const keyOnDisk = () => { try { return !!JSON.parse(readFileSync(join(fresh, 'Local State'), 'utf8')).os_crypt?.encrypted_key; } catch { return false; } };
  await poll(() => { const left = files('local', fresh).includes(PLAIN); assert.ok(left || process.platform !== 'win32' || keyOnDisk(), '키를 저장하기 전에 평문을 지웠다'); return !left; }, '평문이 남아 있다', 40_000);
  assert.equal(statSync(join(session('local', fresh), ENC)).isFile(), true);
  await t.open({ dataDir: fresh });
  assert.equal(await run(), 'passed');
  await t.close();
  assert.deepEqual(plainFiles(fresh, SECRETS), []);
  ok('새로 만든 암호화 키가 저장된 뒤에 평문을 지우고, 재기동해도 세션이 열림');
}));

if ((await Promise.all(flows)).every(Boolean)) console.log('세션 암호화 E2E 통과');
