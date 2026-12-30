// 테마 6종의 기본값·전환·저장·복원과 QA 브라우저 격리를 실제 Electron 앱으로 확인한다. 픽스처와 모의 LLM만 사용한다.
// QA_PILOT_SHOT_DIR을 지정하면 6종 × 5개 화면과 모달·토스트를 그 폴더에 모두 캡처한다. .artifacts/screenshots/themes에는 4종의 주요 화면만 남긴다.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { _electron } from 'playwright';
import { listen } from '../fixtures/listen.mjs';
import { startMockLlm } from '../fixtures/mock-llm.mjs';
import { startFixture } from '../fixtures/server.mjs';
import { dumpRun } from './dump-run.mjs';
import { hiddenUserShot } from './hide-user.mjs';

// 구현(themes.ts)을 불러오지 않고 확정 값을 따로 적어, 잘못 옮긴 색도 잡는다.
const KEYS = ['bg', 'surface', 'sidebar', 'titlebar', 'text', 'muted', 'border', 'hover', 'primary', 'primary-fg', 'ok', 'ok-bg', 'err', 'err-bg', 'warn', 'warn-bg', 'info', 'info-bg', 'heal', 'heal-bg'];
const PALETTE = {
  'github-light': ['light', '#FFFFFF #FFFFFF #F6F8FA #F6F8FA #1F2328 #656D76 #D0D7DE #EAECEF #1F883D #FFFFFF #1A7F37 #DAFBE1 #CF222E #FFEBE9 #9A6700 #FFF8C5 #0969DA #DDF4FF #6E40C9 #F3EBFF'],
  'catppuccin-latte': ['light', '#EFF1F5 #FFFFFF #E6E9EF #DCE0E8 #4C4F69 #6C6F85 #CCD0DA #DCE0E8 #8839EF #FFFFFF #2A681C rgba(64,160,43,0.14) #AE0C2F rgba(210,15,57,0.12) #815211 rgba(223,142,29,0.16) #094DD5 rgba(30,102,245,0.12) #722ED1 rgba(136,57,239,0.13)'],
  'warm-sand': ['light', '#F7F4EE #FFFDF9 #EFEAE0 #E8E1D4 #292524 #78716C #E2D9C8 #E7E0D2 #B45309 #FFFBEB #116731 rgba(21,128,61,0.13) #AE1A1A rgba(185,28,28,0.11) #814E06 rgba(161,98,7,0.14) #9A3412 rgba(154,52,18,0.11) #6D28D9 rgba(109,40,217,0.11)'],
  'github-dark': ['dark', '#0D1117 #161B22 #010409 #161B22 #E6EDF3 #8B949E #30363D #21262D #238636 #FFFFFF #3FB950 rgba(63,185,80,0.15) #F96F68 rgba(248,81,73,0.16) #D29922 rgba(210,153,34,0.16) #58A6FF rgba(88,166,255,0.15) #BC8CFF rgba(188,140,255,0.16)'],
  monokai: ['dark', '#272822 #2D2E27 #1E1F1C #1E1F1C #F8F8F2 #90908A #414339 #383A30 #A6E22E #1E1F1C #A6E22E rgba(166,226,46,0.15) #FC8EB5 rgba(249,38,114,0.17) #E6DB74 rgba(230,219,116,0.16) #66D9EF rgba(102,217,239,0.15) #BE9AFF rgba(174,129,255,0.18)'],
  'crimson-graphite': ['dark', '#0E0E10 #161619 #111114 #1A1A1E #F4F4F5 #9898A2 #27272D #222228 #F43F5E #FFFFFF #4ADE80 rgba(74,222,128,0.14) #FB7B8D rgba(251,113,133,0.17) #FBBF24 rgba(251,191,36,0.15) #FDA4AF rgba(253,164,175,0.14) #C4B5FD rgba(196,181,253,0.16)'],
};
const IDS = Object.keys(PALETTE);
const colorsOf = (id) => { const v = PALETTE[id][1].split(' '); assert.equal(v.length, KEYS.length); return Object.fromEntries(KEYS.map((k, i) => [k, v[i]])); };

const root = join(import.meta.dirname, '..');
const desktop = join(root, 'packages/desktop');
const shots = join(root, '.artifacts/screenshots/themes');
const tmp = mkdtempSync(join(tmpdir(), 'qa-pilot-e2e-theme-'));
const allShots = process.env.QA_PILOT_SHOT_DIR || join(tmp, 'shots');
const executablePath = createRequire(join(desktop, 'package.json'))('electron');
const hook = join(import.meta.dirname, 'os-theme-hook.cjs');

let app;
const ok = (msg) => console.log(`  ✓ ${msg}`);
const problems = [];
async function open(name, env = {}) {
  await app?.close();
  app = await _electron.launch({ executablePath, args: ['-r', hook, desktop], env: { ...process.env, QA_PILOT_DATA_DIR: join(tmp, name), ...env } });
  const page = await app.firstWindow();
  page.setDefaultTimeout(20_000);
  if (!env.QA_E2E_BLOCK_JS) {
    page.on('pageerror', (e) => problems.push(e.message));
    page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
    await page.getByRole('navigation').waitFor();
  }
  return page;
}
const db = (name, f) => { const d = new DatabaseSync(join(tmp, name, 'qa-pilot.sqlite')); try { return f(d); } finally { d.close(); } };
const savedTheme = (name) => db(name, (d) => d.prepare("SELECT value FROM app_settings WHERE key = 'theme'").get()?.value);
const main = () => app.evaluate(({ nativeTheme, BrowserWindow }) => ({ source: nativeTheme.themeSource, bg: BrowserWindow.getAllWindows()[0].getBackgroundColor().toUpperCase() }));
const current = (page) => page.evaluate(() => document.documentElement.dataset.theme);
async function expectTheme(page, id, what) {
  assert.equal(await current(page), id, what);
  assert.deepEqual(await main(), { source: PALETTE[id][0], bg: colorsOf(id).bg }, what);
}
/** 화면 요소의 실제 계산된 색을 확정 값과 비교한다. pick: [이름, CSS 선택자, 속성, 토큰] */
async function expectColors(page, id, pick) {
  const wrong = await page.evaluate(([list, colors]) => {
    const probe = document.body.appendChild(document.createElement('i'));
    probe.style.transition = 'none';
    const norm = (c) => { probe.style.color = c; return getComputedStyle(probe).color; };
    const out = list.flatMap(([name, selector, prop, token]) => {
      const el = document.querySelector(selector);
      const got = el ? getComputedStyle(el)[prop] : '요소 없음';
      return got === norm(colors[token]) ? [] : [`${name}: ${got} ≠ ${token} ${colors[token]}`];
    });
    probe.remove();
    return out;
  }, [pick, colorsOf(id)]);
  assert.deepEqual(wrong, [], id);
}

const site = await startFixture();
const llm = await startMockLlm();
// 브라우저가 알려 주는 색 구성을 제목으로 드러내는 사이트. 스캔하면 사이트 이름이 된다.
const scheme = createServer((_q, r) => { r.setHeader('content-type', 'text/html; charset=utf-8'); r.end(`<!doctype html><title>x</title><h1>색 구성</h1><script>document.title = 'scheme-' + (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')</script>`); });
await listen(scheme);

try {
  // 1. 저장값이 없을 때의 기본값
  for (const os of ['light', 'dark']) {
    const page = await open(`default-${os}`, { QA_E2E_OS: os });
    await expectTheme(page, `github-${os}`, `OS ${os}`);
    assert.equal(savedTheme(`default-${os}`), undefined, '고르지 않은 기본값은 저장하지 않는다');
  }
  ok('저장값 없음: OS 라이트 → github-light, OS 다크 → github-dark (OS 값은 훅으로 고정)');
  if (process.platform === 'win32') {
    const reg = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize', '/v', 'AppsUseLightTheme'], { encoding: 'utf8' });
    const os = /0x0\s*$/m.test(reg) ? 'dark' : 'light';
    await expectTheme(await open('default-real'), `github-${os}`, '실제 OS 값');
    ok(`훅 없이 이 PC의 실제 Windows 설정(${os})과도 일치`);
  }

  // 2. 허용되지 않은 ID
  let page = await open('data', { QA_E2E_OS: 'light' });
  const errors = await page.evaluate(() => Promise.all(['dracula', 'GitHub-Dark', '', null, 1, ['monokai'], { id: 'monokai' }, '__proto__', undefined]
    .map((theme) => window.qa.setTheme({ theme }).then(() => '저장됨', (e) => e.message))));
  assert.ok(errors.every((e) => e.startsWith('잘못된 요청입니다')), errors.join(' / '));
  assert.equal(savedTheme('data'), undefined);
  await expectTheme(page, 'github-light', '거부된 요청은 화면을 바꾸지 않는다');
  ok('허용되지 않은 테마 ID 9종 거부, DB·화면 그대로');

  // 3. 데이터 준비: 라이트에서 한 번 실행하고, 뒤에서 다크로 다시 실행해 비교한다
  const nav = (name) => page.getByRole('navigation').getByRole('button', { name });
  const pickTheme = async (id) => {
    await page.locator(`label:has(input[name=theme][value=${id}])`).click();
    await page.waitForFunction((t) => document.documentElement.dataset.theme === t, id);
    for (let i = 0; savedTheme('data') !== id; i++) { assert.ok(i < 50, `${id} 저장`); await page.waitForTimeout(50); }
  };
  await page.evaluate(async (url) => {
    const { settings } = await window.qa.getState();
    await window.qa.saveSettings({ ...settings, provider: 'openai', openaiBaseUrl: url, headed: false, models: { ...settings.models, openai: { run: 'mock-model', draft: 'mock-draft' } } });
  }, llm.url);
  const { siteId } = await page.evaluate((url) => window.qa.scan({ url, include: [], exclude: [] }), site.url);
  const run = async () => {
    const { runId } = await page.evaluate(async (id) => {
      const s = await window.qa.getSite({ siteId: id });
      return window.qa.startRun({ siteId: id, envId: s.lastEnvId, caseIds: s.suites.flatMap((x) => x.cases).map((c) => c.id), viewports: ['pc'], headed: false, forceAi: true }); // 두 번의 스크린샷을 비교하므로 같은 방식으로 실행한다
    }, siteId);
    await page.getByRole('heading', { name: /^TC-02 ·/ }).waitFor({ timeout: 90_000 });
    await page.waitForFunction((id) => window.qa.getRun({ runId: id }).then((r) => r.status === 'done'), runId);
    return page.evaluate((id) => window.qa.getRun({ runId: id }), runId);
  };
  const lightRun = await run();

  // 4. 6종 전환: 저장하지 않은 입력 유지 + 계산된 색
  await nav(/설정/).click();
  const before = await page.evaluate(async () => (await window.qa.getState()).settings);
  await page.getByLabel('케이스당 최대 AI 스텝 (무한 루프 방지)').fill('33');
  await page.getByLabel('API Key (로컬 암호화 보관)').fill('unsaved-key');
  await page.getByLabel('기본 모델 (실행)').fill('unsaved-model');
  for (const id of [...IDS.slice(1), IDS[0]]) {
    await pickTheme(id);
    await expectTheme(page, id, '전환');
    await page.mouse.move(640, 5);
    await page.evaluate(() => document.activeElement?.blur());
    await page.waitForTimeout(250);
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), PALETTE[id][0]);
    await expectColors(page, id, [
      ['본문 배경', 'body', 'backgroundColor', 'bg'], ['본문 글자', 'body', 'color', 'text'], ['타이틀바', 'header', 'backgroundColor', 'titlebar'],
      ['사이드바', 'nav', 'backgroundColor', 'sidebar'], ['사이드바 선택', '.nav-item.active', 'backgroundColor', 'hover'], ['카드', '.card', 'backgroundColor', 'surface'],
      ['테두리', '.card', 'borderTopColor', 'border'], ['보조 글자', 'h1 + p', 'color', 'muted'], ['주 버튼', '.btn-primary', 'backgroundColor', 'primary'],
      ['주 버튼 글자', '.btn-primary', 'color', 'primary-fg'], ['보조 버튼', '.btn:not(.btn-primary)', 'backgroundColor', 'surface'], ['입력창', 'input.input', 'backgroundColor', 'bg'],
      ['입력창 글자', 'input.input', 'color', 'text'], ['select', 'select.input', 'backgroundColor', 'bg'], ['정보 배지', '.b-info', 'color', 'info'], ['정보 배지 배경', '.b-info', 'backgroundColor', 'info-bg'],
      ['실패 배지', '.b-err', 'color', 'err'], ['실패 배지 배경', '.b-err', 'backgroundColor', 'err-bg'], ['체크박스', 'input[type=checkbox]', 'accentColor', 'info'],
    ]);
    assert.deepEqual(await page.locator('input[name=theme]:checked').evaluateAll((l) => l.map((i) => i.value)), [id]);
    assert.equal(await page.locator('label:has(input[name=theme]:checked)').getByText('✓').count(), 1, '색 외의 선택 표시');
    assert.equal(await page.locator('label:has(input[name=theme])').getByText('✓').count(), 1);
  }
  assert.equal(await page.getByLabel('케이스당 최대 AI 스텝 (무한 루프 방지)').inputValue(), '33');
  assert.equal(await page.getByLabel('API Key (로컬 암호화 보관)').inputValue(), 'unsaved-key');
  assert.equal(await page.getByLabel('기본 모델 (실행)').inputValue(), 'unsaved-model');
  const state = await page.evaluate(() => window.qa.getState());
  assert.deepEqual([state.settings, state.hasKey.openai], [before, false]);
  ok('6종 전환: 계산된 색·color-scheme·themeSource·창 배경 일치, 저장하지 않은 입력 3개 유지(함께 저장되지 않음)');

  // 5. 키보드
  await page.locator('input[name=theme][value=github-light]').focus();
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'catppuccin-latte');
  assert.notEqual(await page.locator('label:has(input[name=theme]:checked)').evaluate((l) => getComputedStyle(l).outlineStyle), 'none', '포커스 링');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  assert.deepEqual((await page.evaluate(() => window.qa.getState())).settings, before, 'Enter로 다른 설정이 저장되면 안 된다');
  ok('키보드(방향키)로 선택, 포커스 링 표시, Enter로 다른 설정이 저장되지 않음');

  // 6. 다크 테마가 QA 브라우저와 리포트 스크린샷에 영향을 주지 않는다
  await pickTheme('monokai');
  const darkRun = await run();
  const jpgs = (r) => r.results.flatMap((x) => { const d = join(tmp, 'data/runs', String(r.id), String(x.id)); return readdirSync(d).sort().map((f) => [`${x.caseCode}/${f}`, readFileSync(join(d, f)).toString('base64')]); });
  assert.ok(jpgs(lightRun).length >= 3);
  // 지출 목록은 실행마다 쌓이므로 상태가 없는 상품 화면(TC-03)으로 비교한다.
  const stable = (r) => jpgs(r).filter(([n]) => n.startsWith('TC-03'));
  assert.ok(stable(lightRun).length >= 1);
  assert.deepEqual(stable(darkRun).map(([n, d]) => [n, d.length]), stable(lightRun).map(([n, d]) => [n, d.length]));
  assert.ok(JSON.stringify(stable(darkRun)) === JSON.stringify(stable(lightRun)), '같은 화면의 스크린샷은 테마와 무관하게 같아야 한다');
  const probe = await page.evaluate((url) => window.qa.scan({ url, include: [], exclude: [] }), `http://127.0.0.1:${scheme.address().port}/`);
  assert.equal((await page.evaluate((id) => window.qa.getSite({ siteId: id }), probe.siteId)).name, 'scheme-light');
  await page.evaluate((id) => window.qa.deleteSite({ siteId: id }), probe.siteId);
  ok(`다크 테마에서도 대상 사이트는 prefers-color-scheme: light, 스크린샷 ${stable(lightRun).length}장이 라이트 때와 바이트까지 동일`);

  // 7. 6종 × 5개 화면 캡처와 화면별 색. 스캔을 IPC로 직접 불러 남은 진행 표시를 새로고침으로 지운다.
  await page.reload();
  await page.getByRole('navigation').waitFor();
  await expectTheme(page, 'monokai', '새로고침');
  const colors = { dashboard: [['실패 KPI', '.card .text-err', 'color', 'err'], ['실패 패널', '.border-l-err', 'borderLeftColor', 'err'], ['검토 패널', '.border-l-heal', 'borderLeftColor', 'heal']], workspace: [['그룹 머리', 'section > div', 'backgroundColor', 'titlebar'], ['통과 배지', 'section .b-ok', 'color', 'ok'], ['통과 배지 배경', 'section .b-ok', 'backgroundColor', 'ok-bg']],
    report: [['지속 실패 배지', '.d-warn', 'color', 'warn'], ['지속 실패 배지 배경', '.d-warn', 'backgroundColor', 'warn-bg'], ['로그 줄', '[role=tabpanel] .bg-err-soft', 'backgroundColor', 'err-bg'], ['로그 글자', '[role=tabpanel] .bg-err-soft', 'color', 'err'], ['선택 탭', '[role=tab][aria-selected=true]', 'borderBottomColor', 'info'], ['선택 스텝', 'ol [aria-current=true]', 'backgroundColor', 'info-bg']],
    zero: [['단계 표시', '.card .text-info', 'color', 'info'], ['URL 입력창', 'form input', 'backgroundColor', 'bg']], settings: [] };
  const main4 = ['settings', 'dashboard', 'workspace', 'report'];
  const keep = { 'github-light': main4, 'catppuccin-latte': ['workspace', 'report'], monokai: main4, 'crimson-graphite': main4 };
  for (const id of IDS) {
    // 앞 테마의 오류 토스트(8초)를 기다리지 않고 새로고침으로 지운다.
    await page.reload();
    await nav(/설정/).click();
    await pickTheme(id);
    const dir = join(allShots, id);
    mkdirSync(dir, { recursive: true });
    const shot = async (name) => {
      await hiddenUserShot(page, join(dir, `${name}.png`));
      if (keep[id]?.includes(name)) { mkdirSync(join(shots, id), { recursive: true }); copyFileSync(join(dir, `${name}.png`), join(shots, id, `${name}.png`)); }
    };
    const screens = {
      settings: async () => {}, dashboard: () => nav(/통합 대시보드/).click(), workspace: () => nav(/월간 가계부/).click(),
      report: async () => { await nav(/최근 실행 리포트/).click(); await page.getByRole('button', { name: /^TC-02/ }).click(); await page.locator('img[alt^="Step"]').evaluate((i) => i.decode()); },
      zero: () => nav(/새 URL 추가/).click(),
    };
    for (const [name, go] of Object.entries(screens)) {
      await go();
      await page.mouse.move(640, 5);
      await page.evaluate(() => document.activeElement?.blur());
      await page.waitForTimeout(250);
      await expectColors(page, id, colors[name]);
      await shot(name);
    }
    await page.getByRole('button', { name: '+ 사이트 직접 등록' }).click();
    await page.getByRole('button', { name: '등록', exact: true }).click(); // 빈 주소라 오류 토스트가 뜬다
    await page.locator('[role=alert]').waitFor();
    await expectColors(page, id, [['모달', '[role=dialog]', 'backgroundColor', 'surface'], ['토스트', '[role=alert]', 'backgroundColor', 'surface'], ['토스트 글자', '[role=alert]', 'color', 'text'], ['오류 토스트 표시', '[role=alert]', 'borderLeftColor', 'err']]);
    await shot('modal-toast');
    await page.getByRole('dialog').getByRole('button', { name: '취소' }).click();
  }
  ok(`6종 × 5개 화면 + 모달·토스트 캡처와 상태 색 확인${process.env.QA_PILOT_SHOT_DIR ? '' : ' (전체 캡처는 임시 폴더라 지워짐)'}`);

  // 8. 재실행 후 복원. OS와 반대 모드를 골라 기본값과 구분한다
  page = await open('data', { QA_E2E_OS: 'light' });
  await expectTheme(page, 'crimson-graphite', '복원');
  page = await open('data', { QA_E2E_OS: 'light', QA_E2E_BLOCK_JS: '1' });
  await page.waitForFunction(() => document.readyState === 'complete');
  await expectTheme(page, 'crimson-graphite', '첫 페인트');
  assert.equal(await page.evaluate(() => document.getElementById('root').childElementCount), 0, 'renderer 스크립트가 막혀 있어야 한다');
  await expectColors(page, 'crimson-graphite', [['첫 화면 배경', 'body', 'backgroundColor', 'bg']]);
  ok('재실행 후 복원, renderer 스크립트가 돌기 전에도 테마 적용');

  // 9. DB의 알 수 없는 값
  await app.close();
  app = undefined;
  db('data', (d) => d.prepare("UPDATE app_settings SET value = 'solarized' WHERE key = 'theme'").run());
  await expectTheme(await open('data', { QA_E2E_OS: 'dark' }), 'github-dark', '알 수 없는 값');
  ok('DB의 알 수 없는 테마는 OS 기본값으로 처리');
  assert.deepEqual(problems, [], 'renderer 오류가 없어야 한다');
  console.log('테마 E2E 통과');
} catch (e) {
  await dumpRun(app);
  throw e;
} finally {
  await app?.close().catch(() => {});
  await Promise.all([site.close(), llm.close(), new Promise((r) => { scheme.closeAllConnections(); scheme.close(r); })]);
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
