// 저장된 캐시를 Playwright 코드로 내보내는 기능을 실제 Electron 앱으로 확인한다.
// [내보내기] 케이스 하나 미리보기·복사·저장 → 사이트 전체(제외한 케이스와 이유) → 세션과 헤더의 값이 코드·IPC·DOM에 0건
//            → 저장한 파일을 실제 playwright test로 실행 → 미리 본 뒤 캐시가 바뀜, 저장 취소·실패 → 손상된 헤더 파일이면 막음 → Esc와 포커스.
// [긴 코드] 케이스 400개의 코드를 화면이 멈추지 않고 보여 주는지, 6종 테마와 최소 창에서 본다. QA_PILOT_SHOT_DIR을 지정하면 6종 테마로 캡처한다.
// 가짜 쿠키와 토큰, 이 파일의 작은 사이트만 쓰고 AI는 부르지 않는다. 클립보드와 저장 창은 모의로 바꿔 이 PC의 클립보드를 읽거나 쓰지 않는다.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright';
import { specHash } from '../packages/core/dist/index.js';
import { e2e, loadSchema, poll, sessionFile } from './e2e-helpers.mjs';

const TOKEN = `hdr-${randomBytes(12).toString('hex')}`;
const COOKIE = `sid-${randomBytes(12).toString('hex')}`;
const ENV = 'e0000000000qa';
const PROFILE = 'p00000000admi';
const THEMES = ['catppuccin-latte', 'warm-sand', 'github-dark', 'monokai', 'crimson-graphite', 'github-light'];
const open = (path) => ({ action: 'goto', intent: `${path} 열기`, relativePath: path });
const sees = (value) => ({ action: 'assert_text_visible', intent: `'${value}' 확인`, value });
const button = (name) => ({ by: 'role', value: 'button', name });

/** 케이스와 pc 캐시를 넣는다. steps가 없으면 캐시가 없고, stale이면 내용이 바뀐 캐시다. */
function seed(d, url, cases) {
  loadSchema(d, 'v0.1', 'v0.2-a1', 'v0.2-a2', 'v0.2-a3', 'v0.2-b5', 'v0.2-b7');
  d.exec(`INSERT INTO sites (id, name, last_env_id, created_at) VALUES (1, '내 가게', 1, 1); INSERT INTO test_suites (id, site_id, name, sort) VALUES (1, 1, '주문', 1), (2, 1, '회원 "정보"', 2);
    INSERT INTO app_settings VALUES ('theme', 'github-light'), ('settings', '{"headed":false,"selfHealingEnabled":false}')`);
  d.prepare("INSERT INTO site_environments (id, site_id, env_key, name, base_url, host, production, sort) VALUES (1, 1, ?, 'QA', ?, ?, 0, 1)").run(ENV, url, new URL(url).host);
  d.prepare("INSERT INTO session_profiles (site_id, profile_key, name, memo, sort) VALUES (1, ?, '관리자', '', 1)").run(PROFILE);
  for (const [i, c] of cases.entries()) {
    const row = { id: i + 1, code: `TC-${String(i + 1).padStart(2, '0')}`, title: c.title, steps: '', expected: '', path: '' };
    d.prepare('INSERT INTO test_cases (id, suite_id, code, title, path, sort, session_key) VALUES (?, ?, ?, ?, ?, ?, ?)').run(row.id, c.suite ?? 1, row.code, row.title, '', row.id, c.session ?? null);
    for (const v of c.steps ? (c.viewports ?? ['pc']) : []) d.prepare('INSERT INTO cached_steps VALUES (?, ?, 1, ?, ?, 1000)').run(row.id, v, specHash(c.stale ? { ...row, title: '고치기 전' } : row), JSON.stringify(c.steps));
  }
}

/** 내보낸 파일을 실제 playwright test로 실행한다. 설치된 playwright가 테스트 러너를 함께 제공하므로 @playwright/test는 그것을 다시 내보내는 패키지로 대신한다. */
const playwright = dirname(createRequire(import.meta.url).resolve('playwright/package.json'));
function runSpec(dir, file, env) {
  const pkg = join(dir, 'node_modules/@playwright/test');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@playwright/test', main: 'index.js' }));
  writeFileSync(join(pkg, 'index.js'), `module.exports = require(${JSON.stringify(join(playwright, 'test.js'))});`);
  writeFileSync(join(dir, 'playwright.config.js'), `module.exports = { testDir: ${JSON.stringify(dir)}, workers: 2${existsSync(chromium.executablePath()) ? '' : ", use: { channel: 'chrome' }"} };`);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(playwright, 'cli.js'), 'test', file, '--reporter=json'], { cwd: dir, env: { ...process.env, FORCE_COLOR: '0', BASE_URL: undefined, ...env }, windowsHide: true });
    let out = '';
    for (const s of ['stdout', 'stderr']) child[s].setEncoding('utf8').on('data', (b) => { out += b; });
    child.on('error', reject);
    child.on('close', () => {
      const all = (s) => [...(s.specs ?? []).map((x) => [x.title, x.tests[0].results.at(-1).status]), ...(s.suites ?? []).flatMap(all)];
      try { resolve({ out, results: Object.fromEntries(JSON.parse(out.slice(out.indexOf('{'))).suites.flatMap(all)) }); } catch { reject(new Error(out)); }
    });
  });
}
/** 클립보드와 저장 창을 앱 안의 모의로 바꾼다. */
const mock = (t) => t.app.evaluate(({ clipboard, dialog }) => {
  globalThis.mock = { text: '', saves: [], file: null };
  clipboard.writeText = async (s) => { globalThis.mock.text = s; };
  clipboard.readText = async () => globalThis.mock.text;
  dialog.showSaveDialog = async (_win, o) => { globalThis.mock.saves.push(o.defaultPath); const { file } = globalThis.mock; return file ? { canceled: false, filePath: file } : { canceled: true, filePath: '' }; };
});
const saveTo = (t, file) => t.app.evaluate((_e, f) => { globalThis.mock.file = f; }, file);
const mocked = (t) => t.app.evaluate(() => globalThis.mock);
/** 화면에 보이는 코드 전체. 아직 그리지 않은 부분도 들어 있다. */
const shown = (dialog) => dialog.getByRole('region', { name: 'Playwright 코드' }).evaluate((e) => e.textContent);

const flows = [];
flows.push(e2e({ name: 'export-playwright', label: '내보내기', calm: true }, async (t) => {
  const { ok, qa, nav, shot } = t;
  const seen = [];
  const url = await t.serve((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization, cookie: req.headers.cookie });
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    const member = req.headers.cookie?.includes(COOKIE) && req.headers.authorization === `Bearer ${TOKEN}`;
    res.end(`<!doctype html><html lang="ko"><title>가게</title><link rel="icon" href="data:,">${req.url === '/me' ? `<h1>${member ? '관리자님' : '로그인이 필요합니다'}</h1>` : '<button onclick="p.textContent=\'주문 완료\'">주문하기</button><p id="p"></p>'}</html>`);
  });
  t.db((d) => seed(d, url, [
    { title: '주문하면 완료 문구가 보인다', session: 'none', viewports: ['pc', 'mobile'], steps: [open('/orders'), { action: 'click', intent: "'주문하기' 클릭", locator: button('주문하기') }, sees('주문 완료')] },
    { title: '제목에 `백틱` ${값} "따옴표" */', suite: 2, session: PROFILE, steps: [open('/me'), sees('관리자님')] },
    { title: '아직 실행하지 않음' },
    { title: '고친 케이스', stale: true, steps: [open('/'), sees('주문하기')] },
    { title: '토큰을 입력하는 케이스', session: 'none', steps: [open('/'), sees(`토큰 ${TOKEN}`)] },
  ]));
  const page = await t.open();
  await mock(t);
  await qa(([key, value]) => window.qa.saveHeader({ envId: 1, profileKey: key, name: 'Authorization', value, replace: false }), [PROFILE, `Bearer ${TOKEN}`]);
  const state = { cookies: [{ name: 'sid', value: COOKIE, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }], origins: [] };
  await t.app.evaluate(async ({ safeStorage }, [file, text]) => {
    const data = (await safeStorage.encryptStringAsync(text)).toString('base64');
    process.getBuiltinModule('node:fs').writeFileSync(file, JSON.stringify({ version: 1, cipher: 'safeStorage', savedAt: Date.now(), data }));
  }, [sessionFile(t.dataDir, 1, ENV, PROFILE), JSON.stringify(state)]);
  await nav(/내 가게/);

  // 1. 케이스 하나
  const one = page.getByRole('dialog', { name: 'TC-01 Playwright 코드' });
  const [copy, save] = ['클립보드 복사', '.spec.ts 파일 저장'].map((name) => page.getByRole('button', { name }));
  await page.getByRole('button', { name: 'TC-03 캐시 없음' }).click();
  await page.getByRole('region', { name: 'TC-03 캐시' }).waitFor();
  const openOne = page.getByRole('button', { name: '.spec.ts 보기 / 내보내기' });
  assert.equal(await openOne.count(), 0, '캐시가 없는 케이스에는 버튼이 없어야 한다');
  await page.getByRole('button', { name: 'TC-01 캐시 0토큰' }).click();
  await openOne.press('Enter');
  await one.getByText('캐시된 1개 포함 · 미캐시 0개 제외').waitFor();
  let code = await shown(one);
  assert.equal(code.match(/^ *test\(/gm).length, 2, 'PC와 모바일을 모두 넣어야 한다');
  await copy.press('Enter');
  await page.getByText('클립보드에 복사했습니다.').waitFor();
  assert.equal((await mocked(t)).text, code, '보이는 코드와 복사한 코드가 같아야 한다');
  const dir = join(t.tmp, 'spec');
  mkdirSync(dir);
  const single = join(dir, 'one.spec.ts');
  await saveTo(t, single);
  await save.press('Enter');
  await page.getByText(/^저장했습니다:/).waitFor();
  assert.equal(readFileSync(single, 'utf8'), code, '보이는 코드와 저장한 코드가 같아야 한다');
  assert.deepEqual((await mocked(t)).saves, ['qa-내-가게-TC-01.spec.ts']);
  await shot('14-export-playwright-case');
  await t.themes('14-export-playwright-case');
  await page.keyboard.press('Escape');
  await one.waitFor({ state: 'detached' });
  assert.ok(await openOne.evaluate((e) => e === document.activeElement), 'Esc로 닫으면 누른 버튼으로 돌아가야 한다');
  await openOne.scrollIntoViewIfNeeded();
  await shot('14-export-playwright-panel');
  await t.themes('14-export-playwright-panel');
  await t.narrow('14-export-playwright-panel-narrow');
  ok('케이스 하나: 미리 본 코드 = 복사한 코드 = 저장한 파일, Esc로 닫으면 포커스가 돌아옴');

  // 2. 사이트 전체
  const whole = page.getByRole('button', { name: 'Playwright .spec.ts 내보내기' });
  const all = page.getByRole('dialog', { name: 'Playwright .spec.ts 내보내기' });
  await whole.click();
  await all.getByText('캐시된 2개 포함 · 미캐시 2개 제외 · 그 밖에 1건 제외').waitFor();
  const excluded = await all.getByRole('list', { name: '제외한 이유' }).getByRole('listitem').allInnerTexts();
  assert.equal(excluded.length, 3);
  for (const [i, why] of [[0, /TC-03 .*저장된 캐시가 없습니다/], [1, /TC-04 .*내용이 바뀌어/], [2, /TC-05 .*저장된 스텝에|TC-05 .*비밀|TC-05 .*토큰/]]) assert.match(excluded[i], why);
  code = await shown(all);
  const env = { session: /storageState: "(QA_STORAGE_STATE_\w+)"/.exec(code)?.[1], header: /"Authorization": "(QA_HEADER_AUTHORIZATION_\w+)"/.exec(code)?.[1] };
  assert.ok(env.session && env.header, '환경 변수 이름만 있어야 한다');
  const wire = await qa(async () => JSON.stringify(await window.qa.previewPlaywright({ siteId: 1, envId: 1 })));
  const encoded = [TOKEN, COOKIE].flatMap((v) => [v, Buffer.from(v).toString('base64').slice(0, -4), encodeURIComponent(v)]);
  for (const [where, text] of [['코드', code], ['IPC', wire], ['화면', await page.content()]]) assert.ok(!encoded.some((v) => text.includes(v)), `${where}에 쿠키나 헤더 값이 있으면 안 된다`);
  await shot('14-export-playwright-site');
  await t.themes('14-export-playwright-site');
  await t.narrow('14-export-playwright-narrow', async () => {
    const box = await all.boundingBox();
    const size = await qa(() => [innerWidth, innerHeight]);
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= size[0] && box.y + box.height <= size[1], '미리보기 창이 최소 창을 넘지 않아야 한다');
    assert.deepEqual(await all.evaluate((e) => [e.scrollWidth <= e.clientWidth, e.scrollHeight <= e.clientHeight]), [true, true], '미리보기 창이 넘치지 않아야 한다');
    for (const b of [copy, save]) assert.ok(await b.isVisible());
  });
  ok('사이트 전체: 제외한 케이스와 이유, 쿠키와 헤더 값 0건(코드, IPC, 화면), 최소 창에서 넘침 없음');

  // 3. 미리 본 뒤에 바뀜, 취소, 실패. 위에서 previewPlaywright를 직접 불렀으므로 창을 다시 연다.
  await page.keyboard.press('Escape');
  await whole.click();
  await all.getByText('캐시된 2개 포함').waitFor();
  const file = join(dir, 'site.spec.ts');
  await saveTo(t, null);
  await save.click();
  await poll(async () => (await mocked(t)).saves.length === 2, '저장 창이 열리지 않았다');
  await poll(async () => (await save.getAttribute('aria-busy')) === 'false', '취소한 뒤 다시 누를 수 있어야 한다');
  assert.equal(await page.locator('[role="alert"].fixed').count(), 0, '취소하면 아무 알림도 없어야 한다');
  await saveTo(t, join(dir, '없는 폴더', 'x.spec.ts'));
  await save.click();
  await page.getByText('파일을 저장하지 못했습니다(ENOENT)').waitFor();
  await saveTo(t, file);
  await qa(() => window.qa.updateCase({ caseId: 3, title: '제목을 바꾼 케이스', steps: '', expected: '', path: '' }));
  await qa(() => window.qa.clearCache({ caseId: 5 }));
  await save.click();
  await page.getByText(/^저장했습니다:/).waitFor();
  assert.equal(readFileSync(file, 'utf8'), await shown(all), '코드에 들어가지 않는 것이 바뀌면 그대로 저장한다');
  await qa(async () => { const s = (await window.qa.getState()).settings; await window.qa.saveSettings({ ...s, timeoutSec: 99 }); });
  const before = (await mocked(t)).text;
  await copy.click();
  await all.getByText('복사하거나 저장하지 않았습니다. 코드를 새로 만들었습니다.').waitFor();
  assert.equal((await mocked(t)).text, before, '바뀐 코드를 복사하면 안 된다');
  await poll(async () => (await shown(all)).includes('timeout: 99000'), '새 코드를 보여 줘야 한다');
  await save.click();
  await poll(() => readFileSync(file, 'utf8').includes('timeout: 99000'), '새 코드를 저장해야 한다');
  await page.keyboard.press('Escape');
  await all.waitFor({ state: 'detached' });
  ok('저장 취소와 실패를 구분하고, 미리 본 뒤에 바뀌면 복사하지 않고 새 코드를 보여 줌');

  // 4. 저장한 파일을 실제로 실행
  const login = join(t.tmp, 'state.json');
  writeFileSync(login, JSON.stringify(state));
  const from = seen.length;
  const [good, missing] = await Promise.all([runSpec(dir, 'site.spec.ts', { [env.session]: login, [env.header]: `Bearer ${TOKEN}` }), (() => { const other = join(t.tmp, 'spec2'); mkdirSync(other); writeFileSync(join(other, 'site.spec.ts'), readFileSync(file)); return runSpec(other, 'site.spec.ts', {}); })()]);
  const names = ['[TC-01 · PC] 주문하면 완료 문구가 보인다', '[TC-01 · 모바일] 주문하면 완료 문구가 보인다', '[TC-02 · PC] 제목에 `백틱` ${값} "따옴표" */'];
  assert.deepEqual(good.results, Object.fromEntries(names.map((n) => [n, 'passed'])), good.out);
  assert.deepEqual(missing.results, { [names[0]]: 'passed', [names[1]]: 'passed', [names[2]]: 'failed' }, '환경 변수가 없으면 그 케이스만 실패해야 한다');
  assert.ok(missing.out.includes(env.session) && missing.out.includes(env.header), '필요한 환경 변수의 이름을 알려야 한다');
  assert.ok(![good.out, missing.out].some((o) => o.includes(TOKEN) || o.includes(COOKIE)), '실행 결과에 값이 없어야 한다');
  const orders = seen.slice(from).filter((r) => r.url === '/orders');
  assert.ok(orders.length === 4 && orders.every((r) => !r.auth && !r.cookie), '비로그인 케이스에는 쿠키도 헤더도 없어야 한다');
  ok('저장한 파일이 playwright test로 3개 모두 통과, 환경 변수가 없으면 이름을 알리며 실패');

  // 5. 미리 본 뒤에 캐시가 모두 사라짐
  await whole.click();
  await all.getByText('캐시된 2개 포함').waitFor();
  await qa(async () => { for (const caseId of [1, 2]) await window.qa.clearCache({ caseId }); });
  const kept = await mocked(t);
  const say = (dialog) => dialog.getByRole('status').allInnerTexts();
  await copy.click();
  await all.getByText('내보낼 케이스가 없어').waitFor();
  await poll(async () => (await say(all)).length === 2, '복사하지 않았다고 알려야 한다');
  const said = (await say(all)).join('\n');
  assert.ok(said.includes('복사하거나 저장하지 않았습니다.') && !said.includes('새로 만들었습니다'), `문구가 서로 맞아야 한다: ${said}`);
  assert.deepEqual(await mocked(t), kept, '복사하거나 저장하면 안 된다');
  assert.equal(await copy.count() + await save.count(), 0);
  await shot('14-export-playwright-empty');
  await page.keyboard.press('Escape');
  await all.waitFor({ state: 'detached' });
  ok('미리 본 뒤에 캐시가 모두 사라지면, 복사하지 않았고 내보낼 케이스가 없다고만 알림');

  // 6. 손상된 헤더 파일
  writeFileSync(join(dirname(sessionFile(t.dataDir, 1, ENV, PROFILE)), 'headers.enc'), 'broken');
  await whole.click();
  await all.getByRole('alert').getByText("QA 환경의 '관리자' 세션").waitFor();
  assert.equal(await all.getByRole('region', { name: 'Playwright 코드' }).count() + await save.count(), 0, '확인할 수 없으면 코드도 저장 버튼도 없어야 한다');
  await shot('14-export-playwright-blocked');
  await page.keyboard.press('Escape');
  await all.waitFor({ state: 'detached' });
  ok('인증 헤더를 읽을 수 없으면 이유를 알리고 막음');
}));

flows.push(e2e({ name: 'export-playwright', label: '긴 코드' }, async (t) => {
  const { ok, qa, nav } = t;
  const steps = [open('/orders'), ...Array.from({ length: 12 }, (_, i) => ({ action: 'fill', intent: `${i + 1}번째 칸 입력`, locator: { by: 'label', value: `칸 ${i + 1}` }, value: `아주 긴 값 ${'가나다라'.repeat(i)}` })), sees('주문 완료')];
  t.db((d) => seed(d, 'http://127.0.0.1:9/', Array.from({ length: 400 }, (_, i) => ({ title: `케이스 ${i + 1}`, session: 'none', steps }))));
  const page = await t.open();
  await mock(t);
  await nav(/내 가게/);
  const all = page.getByRole('dialog', { name: 'Playwright .spec.ts 내보내기' });
  // 화면이 멈춘 가장 긴 시간을 잰다.
  await qa(() => { window.longest = 0; let last = performance.now(); const tick = () => { const now = performance.now(); window.longest = Math.max(window.longest, now - last); last = now; requestAnimationFrame(tick); }; requestAnimationFrame(tick); });
  await page.getByRole('button', { name: 'Playwright .spec.ts 내보내기' }).click();
  await all.getByText('캐시된 400개 포함').waitFor();
  const region = all.getByRole('region', { name: 'Playwright 코드' });
  await region.evaluate(async (e) => { for (let i = 0; i <= 10; i++) { e.scrollTop = (e.scrollHeight * i) / 10; await new Promise((r) => { requestAnimationFrame(r); }); } });
  const code = await shown(all);
  const lines = code.split('\n').length;
  assert.ok(lines > 10_000, `코드가 충분히 길어야 한다: ${lines}줄`);
  const longest = await qa(() => window.longest);
  assert.ok(longest < 1500, `화면이 ${Math.round(longest)}ms 멈췄다`);
  await page.getByRole('button', { name: '클립보드 복사' }).click();
  await page.getByText('클립보드에 복사했습니다.').waitFor();
  assert.equal((await mocked(t)).text, code);
  await region.evaluate((e) => { e.scrollTop = 0; });
  for (const theme of THEMES) {
    const same = await qa((id) => {
      document.documentElement.dataset.theme = id;
      const probe = document.createElement('div');
      document.body.append(probe);
      const token = (name) => { probe.className = name; return getComputedStyle(probe); };
      const pre = getComputedStyle(document.querySelector('pre[aria-label="Playwright 코드"]'));
      const box = getComputedStyle(document.querySelector('[role="dialog"]'));
      const r = [pre.backgroundColor === token('bg-canvas').backgroundColor, box.backgroundColor === token('bg-surface').backgroundColor, pre.color === token('text-fg').color];
      probe.remove();
      return r;
    }, theme);
    assert.deepEqual(same, [true, true, true], `${theme}: 테마의 색을 써야 한다`);
  }
  // 바뀐 것을 알아챈 뒤 다시 만들다가 실패한 경우
  await qa(async () => { const s = (await window.qa.getState()).settings; await window.qa.saveSettings({ ...s, timeoutSec: 99 }); });
  await t.app.evaluate(({ ipcMain }) => { ipcMain.removeHandler('qa:previewPlaywright'); ipcMain.handle('qa:previewPlaywright', async () => ({ ok: false, error: '모의 오류' })); });
  await page.getByRole('button', { name: '클립보드 복사' }).click();
  await all.getByRole('alert').getByText('모의 오류').waitFor();
  const status = all.getByRole('status');
  await status.getByText('복사하거나 저장하지 않았습니다.').waitFor();
  assert.ok(!(await status.innerText()).includes('새로 만들었습니다'), '만들지 못했으면 만들었다고 하면 안 된다');
  assert.equal((await mocked(t)).text, code);
  await page.getByRole('button', { name: '닫기', exact: true }).click();
  await all.waitFor({ state: 'detached' });
  ok(`케이스 400개, ${lines.toLocaleString()}줄: 가장 길게 멈춘 시간 ${Math.round(longest)}ms, 6종 테마의 색`);
}));

if ((await Promise.all(flows)).every(Boolean)) console.log('Playwright 내보내기 E2E 통과');
