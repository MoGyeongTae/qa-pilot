// 대시보드 집계와 리포트 필터를 실제 Electron 앱으로 확인한다: KPI 4개 → 사이트 카드(캐시율·추이·변화) → 2분할 패널에서 케이스로 이동
// → 필터 칩 4종, 기준 변경과 건수, 0건 → 두 줄 헤더 → 실행 중 건수 갱신 → 케이스가 많은 실행과 하나뿐인 실행 → 최소 창 → 빈 상태.
// 실행 기록은 DB에 직접 넣는다. 실제 실행은 저장된 캐시로 한 번만 하므로 AI를 부르지 않는다. 임시 데이터 폴더를 쓴다.
// QA_PILOT_SHOT_DIR을 지정하면 6종 테마의 대시보드·워크스페이스·리포트를 그 폴더에 캡처한다.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { _electron } from 'playwright';
import { listen } from '../fixtures/listen.mjs';
import { specHash } from '../packages/core/dist/index.js';
import { dumpRun } from './dump-run.mjs';
import { hiddenUserShot } from './hide-user.mjs';

const root = join(import.meta.dirname, '..');
const desktop = join(root, 'packages/desktop');
const shots = join(root, '.artifacts/screenshots');
mkdirSync(shots, { recursive: true });
const executablePath = createRequire(join(desktop, 'package.json'))('electron');
const dataDir = mkdtempSync(join(tmpdir(), 'qa-pilot-e2e-dashboard-'));
const ok = (msg) => console.log(`  ✓ ${msg}`);

/** 둘째 케이스의 화면은 release를 부를 때까지 답하지 않는다. */
let release;
const held = new Promise((r) => { release = r; });
const server = createServer(async (req, res) => {
  if (req.url === '/second') await held;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html lang="ko"><title>쇼핑몰</title><link rel="icon" href="data:,"><h1>상품</h1><p>따뜻한 머그컵</p></html>');
});
const shop = `http://127.0.0.1:${await listen(server)}/`;
const db = (f) => { const d = new DatabaseSync(join(dataDir, 'qa-pilot.sqlite')); try { return f(d); } finally { d.close(); } };

const HOUR = 3_600_000;
const now = Date.now();
const locator = (name) => ({ by: 'role', value: 'button', name });
const stepsOf = (name, path = '/') => [
  { action: 'goto', intent: '시작 페이지 진입', relativePath: path },
  ...(name ? [{ action: 'click', intent: '지출 추가 버튼 클릭', locator: locator(name) }] : []),
  { action: 'assert_text_visible', intent: "'상품' 문구 표시 확인", value: '상품' },
];
const recorded = (failed) => JSON.stringify(['시작 페이지 진입', '지출 추가 버튼 클릭', '내역에 표시되는지 확인'].map((title, i) => ({
  index: i + 1, title, action: { type: ['goto', 'click', 'assert_text_visible'][i] }, status: failed && i === 2 ? 'error' : 'ok', ...(failed && i === 2 ? { error: '문구를 찾지 못했습니다' } : {}), url: 'http://budget.test/', durationMs: 400, screenshot: `step-0${i + 1}.jpg`, source: 'cache',
})));
const heals = JSON.stringify([{ stepIndex: 2, intent: '지출 추가 버튼 클릭', beforeLocator: locator('지출 추가'), beforeText: 'button "지출 추가"', afterLocator: locator('+ 내역 등록'), afterText: 'button "+ 내역 등록"', reason: '이름만 바뀐 같은 버튼입니다.' }]);
const CASES = {
  1: ['메인 화면에 제목이 보인다', '지출 항목 추가 후 새로고침해도 유지된다', '카테고리 필터를 고르면 내역이 바뀐다', '음수 금액은 저장되지 않는다'],
  2: ['상품 목록이 보인다', '상품을 검색한다', '장바구니를 연다'], 3: ['소개 화면이 열린다', '연락처가 보인다'], 4: ['문의를 보낸다'],
};
const caseId = (site, n) => site * 10 + n;
/** 실행 하나를 넣는다. 결과는 [케이스 번호, 상태, 실행 방식, LLM 호출 수, 뷰포트] */
function addRun(d, id, site, env, status, hoursAgo, results) {
  d.prepare("INSERT INTO test_runs VALUES (?, ?, ?, 'http://budget.test/', 0, 'mock-model', ?, ?, ?)").run(id, site, env, status, now - hoursAgo * HOUR, now - hoursAgo * HOUR + 9000);
  results.forEach(([n, state, mode = 'cached', calls = 0, viewport = 'pc'], i) => {
    const bad = state !== 'passed';
    d.prepare(`INSERT INTO run_results (id, run_id, case_id, case_code, case_title, viewport, status, summary, steps_json, diagnostics_json, duration_ms, llm_calls, started_at, execution_mode, heals_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id * 100 + i + 1, id, caseId(site, n), `TC-0${n}`, CASES[site][n - 1], viewport, state, bad ? '3번 스텝에서 문구를 찾지 못했습니다.' : '모든 확인을 통과했습니다.', recorded(bad),
      bad ? JSON.stringify([{ kind: 'http', stepIndex: 3, message: '[500 Internal Server Error] POST /api/expenses', url: 'http://budget.test/api/expenses', method: 'POST', status: 500, firstParty: true }]) : '[]',
      bad ? 4200 : 1600, calls, now - hoursAgo * HOUR, mode, mode === 'self-healed' ? heals : null);
  });
}
const P = 'passed';
db((d) => {
  for (const f of ['v0.1-schema.sql', 'v0.2-a1-schema.sql', 'v0.2-a2-schema.sql']) d.exec(readFileSync(join(root, 'fixtures', f), 'utf8'));
  d.exec(`INSERT INTO app_settings VALUES ('theme', 'github-light'), ('settings', '{"headed":false,"selfHealingEnabled":false}')`);
  [['월간 가계부', 'prod', 'http://budget.test/'], ['쇼핑몰', 'local', shop], ['포트폴리오', 'prod', 'http://portfolio.test/'], ['고객센터', 'staging', 'http://help.test/']].forEach(([name, kind, url], i) => {
    const site = i + 1;
    d.prepare('INSERT INTO sites (id, name, last_env_id, created_at) VALUES (?, ?, ?, ?)').run(site, name, site, site);
    d.prepare('INSERT INTO site_environments (id, site_id, kind, base_url, host) VALUES (?, ?, ?, ?, ?)').run(site, site, kind, url, new URL(url).host);
    d.prepare("INSERT INTO test_suites (id, site_id, name, sort) VALUES (?, ?, '핵심 흐름', 1)").run(site, site);
    CASES[site].forEach((title, k) => {
      const c = { title, steps: '', expected: '', path: site === 2 ? ['/', '/second', '/third'][k] : '' };
      d.prepare('INSERT INTO test_cases (id, suite_id, code, title, path, enabled, sort) VALUES (?, ?, ?, ?, ?, 1, ?)').run(caseId(site, k + 1), site, `TC-0${k + 1}`, title, c.path, k);
      if (site < 3) d.prepare("INSERT INTO cached_steps VALUES (?, 'pc', 1, ?, ?, 1000)").run(caseId(site, k + 1), specHash(c), JSON.stringify(site === 2 ? stepsOf(null, c.path) : stepsOf('지출 추가')));
    });
  });
  // 가계부: 완료 6회와 취소 1회. 마지막 실행은 신규 실패, 자가복구(검토 대기), 통과 전환, 지속 실패가 하나씩이다.
  addRun(d, 1, 1, 'prod', 'done', 170, [[1, 'failed'], [2, P], [3, P], [4, P]]);
  addRun(d, 2, 1, 'prod', 'done', 150, [[1, P], [2, P, 'self-healed', 1], [3, P], [4, P]]);
  addRun(d, 3, 1, 'prod', 'done', 120, [[1, P], [2, P], [3, 'failed'], [4, P]]);
  addRun(d, 4, 1, 'prod', 'done', 90, [[1, P], [2, P], [3, P], [4, P]]);
  addRun(d, 5, 1, 'prod', 'done', 60, [[1, P], [2, P], [3, 'failed'], [4, 'failed']]);
  addRun(d, 6, 1, 'prod', 'cancelled', 50, [[1, 'cancelled']]);
  addRun(d, 7, 1, 'prod', 'done', 2, [[1, 'failed', 'cached', 1], [2, P, 'self-healed', 1], [3, P], [4, 'blocked', 'ai', 3]]);
  const c = { title: CASES[1][1], steps: '', expected: '', path: '' };
  d.prepare("INSERT INTO pending_heals VALUES (?, 'pc', 702, 1, ?, ?, ?, ?)").run(caseId(1, 2), specHash(c), JSON.stringify(stepsOf('지출 추가')), JSON.stringify(stepsOf('+ 내역 등록')), now);
  addRun(d, 8, 2, 'local', 'done', 5, [[1, P], [2, P], [3, P]]);
  addRun(d, 9, 3, 'prod', 'done', 30, [[1, 'timeout', 'ai', 4], [1, P, 'ai', 2, 'mobile']]);
  addRun(d, 10, 3, 'prod', 'done', 26, [[1, P], [1, P, 'ai', 2, 'mobile']]);
});

let app;
let page;
const problems = [];
const qa = (f, arg) => page.evaluate(f, arg);
const nav = (name) => page.getByRole('navigation').getByRole('button', { name }).click();
const region = (name) => page.getByRole('region', { name, exact: true });
const flat = async (l) => (await l.innerText()).replace(/\s+/g, ' ').trim();
const card = (name) => page.getByRole('article', { name });
const kpis = async () => { const out = {}; for (const k of ['관리 사이트', '최근 전체 통과율', '캐시 실행 비율', '확인 필요']) out[k] = await flat(region(k)); return out; };
const filters = () => page.getByRole('group', { name: '케이스 필터' }).getByRole('button');
const chips = () => filters().allInnerTexts();
const chip = (name) => page.getByRole('group', { name: '케이스 필터' }).getByRole('button', { name });
const list = () => page.getByRole('list', { name: '이 실행의 케이스' }).getByRole('button');
const opened = (code) => page.getByRole('heading', { name: new RegExp(`^${code} ·`) }).waitFor();
const lane = async (name) => flat(page.getByRole('group', { name, exact: true }));
const until = async (f, want, what) => { let got; for (const end = Date.now() + 15_000; Date.now() < end; await page.waitForTimeout(50)) { got = await f(); if (JSON.stringify(got) === JSON.stringify(want)) return; } assert.deepEqual(got, want, what); };
const dashboard = async () => { await nav(/통합 대시보드/); await region('관리 사이트').waitFor(); };
const shot = async (name) => { await page.getByRole('alert').waitFor({ state: 'detached' }); await page.mouse.move(640, 5); await hiddenUserShot(page, join(shots, `${name}.png`)); };
const themes = async (name) => {
  if (!process.env.QA_PILOT_SHOT_DIR) return;
  for (const theme of ['catppuccin-latte', 'warm-sand', 'github-dark', 'monokai', 'crimson-graphite', 'github-light']) {
    await qa((t) => { document.documentElement.dataset.theme = t; }, theme);
    await page.waitForTimeout(250);
    await hiddenUserShot(page, join(process.env.QA_PILOT_SHOT_DIR, `a4-${name}-${theme}.png`));
  }
};
/** 추이 도트마다 호버와 키보드 포커스로 툴팁을 띄워 본문(main) 안에 다 보이는지 확인한다. 도트가 본문 맨 위에 닿게 스크롤한 상태도 본다. */
const tips = async (where) => {
  const all = page.locator('article li > button[data-state]');
  const cut = [];
  const check = async (what) => {
    const got = await qa(() => {
      const main = document.querySelector('main');
      const m = main.getBoundingClientRect();
      const shown = [...document.querySelectorAll('article li > button[data-state] + span')].filter((e) => e.offsetWidth).map((e) => e.getBoundingClientRect());
      return { n: shown.length, out: shown.map((r) => ({ left: m.left - r.left, top: m.top - r.top, right: r.right - (m.left + main.clientWidth), bottom: r.bottom - (m.top + main.clientHeight) })) };
    });
    const over = got.out.flatMap((o) => Object.entries(o).filter(([, px]) => px > 0.5).map(([side, px]) => `${side} ${Math.round(px)}px`));
    if (got.n !== 1 || over.length) cut.push(`${what}: ${got.n}개 ${over.join(', ')}`);
  };
  const count = await all.count();
  // 문구의 길이는 시각과 건수에 따라 다르다. 실제로 나올 수 있는 긴 문구로 고정한다.
  const texts = await qa(() => [...document.querySelectorAll('article li > button[data-state] + span')].map((e) => { const old = e.firstChild.data; e.firstChild.data = '2026. 12. 30. 오전 10:10:10 · Staging · 100/120 통과'; return old; }));
  for (let i = 0; i < count; i++) {
    const dot = all.nth(i);
    const name = `${i + 1}번째 도트`;
    await qa(() => document.activeElement.blur());
    // 창 크기를 바꾼 직후에는 올려 둔 마우스가 풀릴 수 있어, 툴팁이 뜰 때까지 다시 올린다. 끝내 뜨지 않으면 check가 0개로 잡는다.
    for (let n = 0; n < 5 && !(await dot.evaluate((b) => b.nextElementSibling.offsetWidth)); n++) {
      await page.mouse.move(640, 5);
      await dot.hover();
      await page.waitForTimeout(50);
    }
    await check(`${name} 호버`);
    await dot.evaluate((b) => { const main = b.closest('main'); main.scrollTop += b.getBoundingClientRect().top - main.getBoundingClientRect().top; });
    await page.mouse.move(640, 5);
    const { x, y, width, height } = await dot.boundingBox();
    await page.mouse.move(x + width / 2, y + height / 2);
    await check(`${name} 스크롤 뒤 호버`);
    await page.mouse.move(640, 5);
    await dot.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    assert.equal(await dot.evaluate((b) => b === document.activeElement), true);
    await check(`${name} 포커스`);
  }
  await qa(() => { document.activeElement.blur(); document.querySelector('main').scrollTop = 0; });
  await qa((old) => document.querySelectorAll('article li > button[data-state] + span').forEach((e, i) => { e.firstChild.data = old[i]; }), texts);
  assert.ok(count >= 8);
  assert.deepEqual(cut, [], `${where}에서 툴팁이 본문 밖으로 잘리면 안 된다`);
};
/** 창을 가장 작게 줄여 가로로 넘치거나 글자가 잘리는 곳이 없는지 확인한다. */
const narrow = async (name, during) => {
  const size = (w, h) => app.evaluate(({ BrowserWindow }, s) => BrowserWindow.getAllWindows()[0].setSize(...s), [w, h]);
  await size(940, 640);
  await page.waitForFunction(() => innerWidth < 960);
  const cut = await qa(() => [document.documentElement, document.querySelector('main'), ...document.querySelectorAll('main .badge, main .tag, main .delta, main .chip, main .btn, main section, main article, main figure, main ul, main ol')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => `${e.tagName} ${e.innerText.slice(0, 60)}`));
  await during?.();
  await shot(name);
  await size(1280, 840);
  await page.waitForFunction(() => innerWidth > 1200);
  assert.deepEqual(cut, [], '좁은 창에서 넘치는 곳이 없어야 한다');
};

try {
  app = await _electron.launch({ executablePath, args: ['-r', join(import.meta.dirname, 'os-theme-hook.cjs'), desktop], env: { ...process.env, QA_E2E_OS: 'light', QA_PILOT_DATA_DIR: dataDir } });
  page = await app.firstWindow();
  page.setDefaultTimeout(15_000);
  page.on('pageerror', (e) => problems.push(e.message));
  // 넣어 둔 기록에는 스크린샷 파일이 없다.
  page.on('console', (m) => m.type() === 'error' && !m.location().url.startsWith('qa-shot:') && problems.push(m.text()));
  await page.getByText('등록된 4개 사이트의 최근 자동 검증 현황').waitFor();

  // 1. KPI. 케이스별 최근 결과는 가계부 2/4, 쇼핑몰 3/3, 포트폴리오 1/1(PC와 모바일을 한 케이스로)이고, 직전 결과가 있는 케이스는 가계부 2/4, 포트폴리오 0/1이었다.
  assert.deepEqual(await kpis(), {
    '관리 사이트': '관리 사이트 4개 총 10개 케이스',
    '최근 전체 통과율': '최근 전체 통과율 ▲ +20.0%p 75.0% 케이스별 최근 결과 6/8건 통과',
    '캐시 실행 비율': '캐시 실행 비율 50.0% 케이스별 최근 결과 4/8건 0토큰',
    '확인 필요': '확인 필요 3건 실패 2 (신규 1) · 복구 검토 1',
  });
  assert.equal(await region('최근 전체 통과율').getByText(/%p$/).getAttribute('title'), '케이스별 직전 결과와 비교한 값입니다. 직전 결과가 있는 케이스 5/8개 기준: 40% (2/5) → 60% (3/5)');
  for (const [name, value, text] of [['최근 전체 통과율', '75', '75.0%, 8건 중 6건 통과'], ['캐시 실행 비율', '50', '50.0%, 8건 중 4건 0토큰']]) {
    const bar = page.getByRole('progressbar', { name });
    assert.deepEqual([await bar.getAttribute('aria-valuenow'), await bar.getAttribute('aria-valuetext')], [value, text]);
  }
  for (const [name, n] of [['월간 가계부', '2/4'], ['쇼핑몰', '3/3'], ['포트폴리오', '1/1']]) await page.getByRole('navigation').getByRole('button', { name }).getByText(n, { exact: true }).waitFor();
  ok('KPI 4개: 값, 직전 결과가 있는 케이스끼리 계산한 증감(%p), 왼쪽 메뉴와 같은 N/M, 프로그레스 바의 이름과 값');

  // 2. 사이트 카드
  const dots = (name) => card(name).getByRole('list').getByRole('button');
  const states = (name) => dots(name).evaluateAll((l) => l.map((b) => b.dataset.state));
  assert.deepEqual(await states('월간 가계부'), ['healed', 'failed', 'passed', 'failed', 'failed'], '취소된 실행을 빼고 최근 5회를 오래된 것부터');
  assert.deepEqual([await states('쇼핑몰'), await states('포트폴리오'), await dots('고객센터').count()], [['passed'], ['failed', 'passed'], 0]);
  assert.equal(new Set(await dots('월간 가계부').locator('svg').evaluateAll((l) => l.map((s) => s.innerHTML))).size, 3, '도트는 색 말고 모양으로도 구분되어야 한다');
  assert.match(await dots('월간 가계부').first().getAttribute('aria-label'), /\d{4}\. .* · Prod · 4\/4 통과 · 통과 · 자가복구 있음, 리포트 열기/);
  const tip = card('월간 가계부').getByText(/2\/4 통과\s*실패·오류 포함/).last();
  assert.equal(await tip.isVisible(), false);
  await dots('월간 가계부').last().focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  assert.equal(await tip.isVisible(), true, '키보드로도 툴팁을 볼 수 있어야 한다');
  for (const text of ['신규 실패 1', '캐시 25%', '지속 실패 1', '통과 전환 1', '복구 검토 1', '케이스 2/4 통과']) await card('월간 가계부').getByText(text, { exact: true }).waitFor();
  assert.equal(await card('월간 가계부').getByText('모두 통과', { exact: true }).count(), 0);
  for (const text of ['모두 통과', '캐시 100%', '신규 3']) await card('쇼핑몰').getByText(text, { exact: true }).waitFor();
  for (const text of ['모두 통과', '캐시 0%', '통과 전환 1', '케이스 1/1 통과']) await card('포트폴리오').getByText(text, { exact: true }).waitFor();
  const cacheTag = async (name) => (await card(name).getByText(/^캐시 \d+%$/).getAttribute('class')).split(' ').includes('t-cache');
  assert.deepEqual([await cacheTag('쇼핑몰'), await cacheTag('포트폴리오')], [true, false], '0%이면 캐시 색을 쓰지 않는다');
  await card('고객센터').getByText('미실행', { exact: true }).waitFor();
  assert.equal(await card('고객센터').getByText(/캐시 \d/).count(), 0, '이력이 없으면 캐시율도 없다');
  await page.evaluate(() => document.activeElement.blur());
  await shot('9-dashboard');
  await themes('dashboard');
  await tips('기본 창');
  await narrow('9b-dashboard-narrow', () => tips('최소 창'));
  ok('사이트 카드: 캐시율, 추이 도트(순서·모양), 툴팁이 잘리지 않음(호버·포커스·스크롤, 최소 창), 변화 건수, 이상이 없으면 모두 통과');

  // 3. 패널에서 이동
  const failures = region('실패 · 회귀 확인').getByRole('listitem');
  assert.deepEqual((await failures.allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').match(/^(.*?TC-\d+).*?(신규 실패|지속 실패) (\S+(?: 불가)?)/).slice(1)), [['월간 가계부 · TC-01', '신규 실패', '실패'], ['월간 가계부 · TC-04', '지속 실패', '검증 불가']]);
  await region('자가복구 검토 대기').getByText('승인 전 캐시 불변').waitFor();
  await region('자가복구 검토 대기').getByText('button "지출 추가" → button "+ 내역 등록"').waitFor();
  await failures.nth(1).click();
  await opened('TC-04');
  assert.deepEqual(await chips(), ['전체 (4)', '실패 · 신규 실패 (2)', '자가복구 · 검토 (2)', '통과 전환 (1)']);
  await dashboard();
  // 자가복구한 TC-02는 이 실행의 첫 결과(TC-01)가 아니다.
  await dots('월간 가계부').first().click();
  const heading = page.getByRole('heading', { name: /^TC-\d+ ·/ });
  await heading.waitFor();
  assert.match(await heading.innerText(), /^TC-02 ·/, '마름모를 누르면 자가복구한 케이스가 열려야 한다');
  assert.match(await lane('실행 정보'), /자가복구/);
  await dashboard();
  await failures.first().getByRole('button').focus();
  await page.keyboard.press('Enter');
  await opened('TC-01');
  assert.equal(await page.evaluate(() => document.querySelector('main').scrollTop), 0, '새로 연 리포트는 맨 위부터 보여야 한다');
  ok('패널: 신규 실패가 맨 위, 누르거나 Enter로 그 케이스의 리포트가 열림, 마름모 도트는 자가복구한 케이스를 엶');

  // 4. 두 줄 헤더
  assert.match(await lane('실행 정보'), /^실행 정보 실패 캐시 \+ AI 복구 시도 3스텝 · LLM 1회 · PC \(1440×900\)$/);
  assert.match(await lane('직전 비교'), /^직전 비교 신규 실패 통과 → 실패 새 오류 1종 API 비교 불가 \(두 실행 모두 횟수 기록이 없습니다\) 소요 1\.6s → 4\.2s \(\+2\.6s\) 기준: .* 결과 · 기존 오류 0종 · 사라진 오류 0종 한쪽 실행의 소요 시간에 자가복구가 포함되어 있습니다\.$/);
  await shot('9c-report');
  await themes('report');
  await narrow('9d-report-narrow', async () => {
    const box = async (l) => (await l.boundingBox()).width;
    assert.ok(await box(page.getByRole('list', { name: '스텝 타임라인' })) > 380 && await box(page.getByRole('list', { name: '이 실행의 케이스' })) > 180, '좁은 창에서도 목록과 타임라인을 쓸 수 있어야 한다');
  });

  // 5. 필터 칩
  const codes = async () => (await list().allInnerTexts()).map((t) => t.match(/TC-\d+/)[0]);
  const pressed = async () => Promise.all((await filters().all()).map((b) => b.getAttribute('aria-pressed')));
  await chip(/^통과 전환/).click();
  await opened('TC-03');
  assert.deepEqual([await codes(), await pressed()], [['TC-03'], ['false', 'false', 'false', 'true']]);
  await chip(/^자가복구/).focus();
  await page.keyboard.press('Space');
  await opened('TC-01');
  assert.deepEqual(await codes(), ['TC-01', 'TC-02']);
  await list().nth(1).click();
  await opened('TC-02');
  assert.match(await lane('직전 비교'), /^직전 비교 통과 유지 새 오류 0종/);
  await chip(/^실패/).click();
  await opened('TC-01');
  assert.deepEqual(await codes(), ['TC-01', 'TC-04']);
  await list().nth(1).click();
  await opened('TC-04');
  await chip(/^전체/).click();
  assert.deepEqual(await codes(), ['TC-01', 'TC-02', 'TC-03', 'TC-04']);
  await opened('TC-04');
  ok('필터 칩 4종: 목록을 거르고, 보던 케이스가 빠지면 첫 번째로 맞는 케이스를 엶');

  // 기준을 바꾸면 통과 전환 건수가 바뀐다. 4번 실행에서는 모두 통과했다.
  const base = region('필터와 비교 기준').getByRole('combobox', { name: /^비교 기준/ });
  await chip(/^통과 전환/).click();
  await opened('TC-03');
  await base.selectOption('4');
  await page.getByRole('status').getByText('이 필터에 맞는 케이스가 없습니다.').waitFor();
  assert.deepEqual(await chips(), ['전체 (4)', '실패 · 신규 실패 (2)', '자가복구 · 검토 (2)', '통과 전환 (0)']);
  // 칩 건수는 1번 실행을 기준으로 해도 같으므로 상태 변화 건수로 화면이 바뀐 것을 확인한다.
  const changes = async () => flat(region('필터와 비교 기준').getByRole('group', { name: '상태 변화 요약' }));
  await until(changes, '신규 실패 2건 지속 실패 0건');
  await shot('9e-report-empty');
  await base.selectOption('1');
  await until(changes, '신규 실패 1건 지속 실패 1건');
  await until(chips, ['전체 (4)', '실패 · 신규 실패 (2)', '자가복구 · 검토 (2)', '통과 전환 (0)']);
  await base.selectOption('');
  await opened('TC-03');
  assert.equal((await chips())[3], '통과 전환 (1)');
  // 필터에 가려지는 케이스를 밖에서 열면 필터를 푼다.
  await dashboard();
  await page.getByRole('button', { name: 'TC-02 복구 제안 검토' }).click();
  await opened('TC-02');
  assert.deepEqual(await pressed(), ['true', 'false', 'false', 'false']);
  await page.getByRole('region', { name: '복구 제안' }).getByRole('button', { name: '변경 수락' }).waitFor();
  await chip(/^통과 전환/).click();
  await opened('TC-03');
  await nav(/월간 가계부/);
  await page.getByRole('button', { name: 'TC-01 신규 실패' }).waitFor();
  const types = await page.locator('main button:is(.badge, .tag, .delta)').evaluateAll((l) => l.map((b) => b.getAttribute('type')));
  assert.deepEqual([types.length > 0, new Set(types)], [true, new Set(['button'])]);
  await shot('9f-workspace');
  await themes('workspace');
  await narrow('9g-workspace-narrow');
  await page.getByRole('button', { name: '검증 불가 · 보기' }).click();
  await opened('TC-04');
  assert.deepEqual(await pressed(), ['true', 'false', 'false', 'false']);
  ok('비교 기준을 바꾸면 건수와 목록이 함께 바뀜, 0건 안내, 밖에서 연 케이스는 필터에 가려지지 않음');

  // 6. 거절하면 대시보드와 필터 건수가 줄어든다. 뷰포트가 섞인 실행은 결과 단위로 센다.
  await qa(() => window.qa.rejectHeal({ caseId: 12, viewport: 'pc' }));
  await list().filter({ hasText: '검토 필요' }).waitFor({ state: 'detached' });
  assert.equal((await chips())[2], '자가복구 · 검토 (2)', '검토가 끝나도 자가복구한 결과로 남는다');
  await dashboard();
  await until(() => flat(region('확인 필요')), '확인 필요 2건 실패 2 (신규 1) · 복구 검토 0');
  await region('자가복구 검토 대기').getByText('검토할 복구 제안이 없습니다.').waitFor();
  await card('포트폴리오').getByRole('button', { name: '리포트', exact: true }).click();
  await opened('TC-01');
  assert.deepEqual([(await chips())[0], (await list().allInnerTexts()).map((t) => t.split('\n')[0])], ['전체 (2)', ['TC-01 PC', 'TC-01 모바일']]);
  await dashboard();
  await dots('쇼핑몰').first().click();
  await opened('TC-01');
  assert.match(await lane('직전 비교'), /^직전 비교 신규 비교 기준 없음 \(첫 실행\)$/);
  assert.match(await lane('실행 정보'), /소요 1\.6초$/);
  ok('거절하면 확인 필요와 패널이 함께 줄어듦, PC·모바일은 따로 셈, 도트를 누르면 그 실행, 첫 실행 안내');

  // 7. 실행 중에 연 리포트
  const { runId } = await qa(() => window.qa.startRun({ siteId: 2, envId: 2, caseIds: [21, 22, 23], viewports: ['pc'], headed: false }));
  const results = () => qa((id) => window.qa.getRun({ runId: id }).then((r) => r.results), runId);
  await until(async () => (await results()).map((r) => r.status), ['passed', 'running']);
  await dashboard();
  // 완료한 TC-01은 바로 최근 결과가 되어 직전(8번 실행)과 비교된다. 실행 중인 TC-02는 이전 결과 그대로다.
  await until(() => flat(region('최근 전체 통과율')), '최근 전체 통과율 ▲ +16.7%p 75.0% 케이스별 최근 결과 6/8건 통과');
  await nav(/쇼핑몰/);
  await page.getByRole('button', { name: '통과 · 보기' }).first().click();
  await opened('TC-01');
  await until(chips, ['전체 (2)', '실패 · 신규 실패 (0)', '자가복구 · 검토 (0)', '통과 전환 (0)']);
  release();
  await until(chips, ['전체 (3)', '실패 · 신규 실패 (0)', '자가복구 · 검토 (0)', '통과 전환 (0)']);
  await page.getByText(/3\/3 통과 · 캐시 0토큰 3건$/).waitFor();
  assert.deepEqual((await results()).map((r) => [r.status, r.llmCalls]), [[P, 0], [P, 0], [P, 0]]);
  await page.getByRole('img', { name: 'Step 2 화면', exact: true }).evaluate((i) => i.decode());
  await shot('9h-report-live');
  ok('실행 중인 리포트를 열어 두면 건수와 목록이 진행에 맞춰 늘어남, KPI에는 완료한 케이스만 반영');

  // 취소된 실행만 있는 사이트. 완료한 PC 결과만 세고, 취소된 모바일 결과는 0토큰으로 세지 않는다.
  db((d) => addRun(d, 90, 4, 'staging', 'cancelled', 1, [[1, P], [1, 'cancelled', 'cached', 0, 'mobile']]));
  await qa(() => location.reload());
  await region('관리 사이트').waitFor();
  const help = card('고객센터');
  assert.deepEqual([await help.getByText('케이스 1/1 통과').count(), await help.getByText('캐시 100%').count(), await dots('고객센터').count(), await help.getByRole('button', { name: '리포트', exact: true }).count()], [1, 1, 0, 1]);
  await help.getByRole('button', { name: '리포트', exact: true }).click();
  await opened('TC-01');
  assert.match(await flat(page.locator('main')), /1\/2 통과 · 캐시 0토큰 1건 · 중단됨/);
  ok('취소된 실행만 있는 사이트: 캐시율과 N/M이 나오고 추이는 없음, 리포트가 열림, 취소된 결과는 0토큰에서 빠짐');

  // 8. 케이스가 많은 실행과 하나뿐인 실행
  db((d) => {
    const add = d.prepare("INSERT INTO test_cases (id, suite_id, code, title, enabled, sort) VALUES (?, 4, ?, ?, 1, ?)");
    for (let n = 2; n <= 60; n++) { add.run(400 + n, `TC-${String(n).padStart(2, '0')}`, `아주 긴 제목이 있는 고객센터 케이스를 확인한다 ${n}번째`, n); }
    d.prepare("INSERT INTO test_runs VALUES (100, 4, 'staging', 'http://help.test/', 0, 'm', 'done', ?, ?), (101, 4, 'staging', 'http://help.test/', 0, 'm', 'done', ?, ?)").run(now, now, now, now);
    const put = d.prepare("INSERT INTO run_results (run_id, case_id, case_code, case_title, viewport, status, summary, steps_json, duration_ms, started_at, execution_mode) VALUES (?, ?, ?, ?, 'pc', ?, '요약', ?, 1000, ?, 'cached')");
    for (let n = 2; n <= 60; n++) put.run(100, 400 + n, `TC-${String(n).padStart(2, '0')}`, `아주 긴 제목이 있는 고객센터 케이스를 확인한다 ${n}번째`, n === 55 ? 'failed' : P, recorded(n === 55), now);
    put.run(101, 41, 'TC-01', CASES[4][0], P, recorded(false), now);
  });
  await qa(() => location.reload());
  await region('관리 사이트').waitFor();
  await region('실패 · 회귀 확인').getByRole('button', { name: '고객센터 TC-55 리포트 보기' }).click();
  await opened('TC-55');
  assert.equal(await list().count(), 59);
  const seen = await list().filter({ hasText: 'TC-55' }).evaluate((b) => { const [r, u] = [b.getBoundingClientRect(), b.closest('ul').getBoundingClientRect()]; return r.top >= u.top - 1 && r.bottom <= u.bottom + 1 && u.bottom <= innerHeight; });
  assert.ok(seen, '고른 케이스와 목록이 창 안에 보여야 한다');
  await shot('9i-report-many');
  await narrow('9j-report-many-narrow');
  await dashboard();
  await card('고객센터').getByRole('button', { name: '리포트', exact: true }).click();
  await opened('TC-01');
  assert.deepEqual([await chips().then((c) => c[0]), await page.getByRole('list', { name: '이 실행의 케이스' }).count()], ['전체 (1)', 0]);
  await narrow('9k-report-single-narrow');
  ok('케이스 59개: 고른 케이스가 목록 안에 보임, 하나뿐이면 목록 대신 상세를 넓게, 최소 창에서 넘침 없음');

  // 9. 빈 상태. 삭제된 케이스의 실패는 확인할 수 없으므로 세지 않는다.
  await qa(async () => { for (const caseId of [11, 14, 455]) await window.qa.deleteCase({ caseId }); });
  await dashboard();
  await region('실패 · 회귀 확인').getByText('최근 결과에 실패한 케이스가 없습니다.').waitFor();
  assert.equal(await flat(region('확인 필요')), '확인 필요 0건 실패 0 · 복구 검토 0');
  db((d) => d.exec('PRAGMA foreign_keys = ON; DELETE FROM test_runs'));
  await qa(() => location.reload());
  await region('실패 · 회귀 확인').getByText('아직 실행한 케이스가 없습니다.').waitFor();
  assert.deepEqual([(await kpis())['최근 전체 통과율'], (await kpis())['캐시 실행 비율']], ['최근 전체 통과율 — 완료한 결과 없음', '캐시 실행 비율 — 완료한 결과 없음']);
  assert.equal(await page.getByRole('progressbar').count(), 0);
  await shot('9l-dashboard-empty');
  await qa(async () => { for (const siteId of [1, 2, 3, 4]) await window.qa.deleteSite({ siteId }); });
  await qa(() => location.reload());
  await page.getByRole('heading', { name: '테스트할 웹 주소를 입력해 시작하세요' }).waitFor();
  ok('빈 상태: 실패 없음, 완료한 결과 없음(—), 사이트를 모두 지우면 시작 화면');
  assert.deepEqual(problems, [], 'renderer 오류가 없어야 한다');
  console.log('대시보드 E2E 통과');
} catch (e) {
  console.error(e);
  if (app) await dumpRun(app);
  await page?.screenshot({ path: join(shots, 'dashboard-failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  release();
  await app?.close().catch(() => {});
  await new Promise((r) => { server.closeAllConnections(); server.close(r); });
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
