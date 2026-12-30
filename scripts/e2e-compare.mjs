// 회귀 비교를 실제 Electron 앱으로 확인한다: v3 DB의 과거 결과 → 통과 → 신규 실패(새 오류, API 급증, 전/후 화면) → 통과 전환 → 기준 바꾸기
// → 신규·지속 실패 → 비교 대상 없음 → 취소된 실행의 완료 결과가 기준 → 실행 방식 이름 → 모바일 → 없는 스크린샷, 맞는 스텝이 없는 기준, 깨진 기록 → 재시작.
// 저장된 캐시로만 실행하므로 AI를 부르지 않는다. 이 파일의 작은 사이트와 임시 데이터 폴더를 쓴다.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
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
const dataDir = mkdtempSync(join(tmpdir(), 'qa-pilot-e2e-compare-'));
const ok = (msg) => console.log(`  ✓ ${msg}`);

// 상세 화면은 정해진 수만큼 API를 부르고, 모두 끝난 뒤에 제목을 그린다.
const GOOD = { heading: '상품 상세', calls: 3, broken: false };
const BAD = { heading: '점검 중', calls: 12, broken: true };
const look = { ...GOOD };
let visit = 1000;
/** 상품 목록을 stall번 더 열면 그 요청에는 답하지 않는다. 실행을 정해진 케이스에서 멈춰 둘 때 쓴다. */
let stall = Infinity;
const DETAIL = () => `<h1 id="h">불러오는 중</h1><p>따뜻한 머그컵 · 12,000원</p><script>(async () => {
  for (let i = 0; i < ${look.calls - (look.broken ? 2 : 1)}; i++) await fetch('/api/detail?n=' + i);
  await fetch('/api/legacy/${++visit}');
  ${look.broken ? `await fetch('/api/stock/${visit}?t=${visit}'); console.error('재고를 읽지 못했습니다 #${visit}');` : ''}
  h.textContent = '${look.heading}'; })();</script>`;
const server = createServer((req, res) => {
  const path = req.url.split('?')[0];
  if (path.startsWith('/api/')) { res.writeHead(path.startsWith('/api/legacy') ? 404 : path.startsWith('/api/stock') ? 500 : 200, { 'content-type': 'application/json' }); return res.end('{}'); }
  if (path === '/products' && --stall === 0) return;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html lang="ko"><title>쇼핑몰</title><meta name="viewport" content="width=device-width"><link rel="icon" href="data:,"><style>body{font:18px "Malgun Gothic";margin:40px;background:${look.broken ? '#fee2e2' : '#ecfdf5'}}</style>${path.startsWith('/product/') ? DETAIL() : '<h1>상품</h1><p><a href="/product/1">상품 1</a></p>'}</html>`);
});
const url = `http://127.0.0.1:${await listen(server)}/`;
const db = (f) => { const d = new DatabaseSync(join(dataDir, 'qa-pilot.sqlite')); try { return f(d); } finally { d.close(); } };

const CASES = [{ title: '상품 목록에서 상세로 이동', path: '/products' }, { title: '목록에 상품이 보인다', path: '/products' }].map((c) => ({ steps: '', expected: '', ...c }));
const START = { action: 'goto', intent: '시작 페이지 진입', relativePath: '/products' };
const STEPS = [
  [START, { action: 'click', intent: '첫 상품 링크 클릭', locator: { by: 'role', value: 'link', name: '상품 1' } }, { action: 'assert_text_visible', intent: "'상품 상세' 문구 표시 확인", value: '상품 상세' }],
  [START, { action: 'assert_text_visible', intent: "'상품 1' 문구 표시 확인", value: '상품 1' }],
];
const oldSteps = ['navigate', 'click', 'assert_text_visible'].map((type, i) => ({ index: i + 1, title: STEPS[0][i].intent, action: { type }, status: 'ok', url, durationMs: 100, screenshot: `step-0${i + 1}.jpg`, source: 'cache' }));
// v0.2 A-2가 남긴 데이터. API 횟수가 없고 스크린샷 파일도 지워졌다.
db((d) => {
  for (const f of ['v0.1-schema.sql', 'v0.2-a1-schema.sql', 'v0.2-a2-schema.sql']) d.exec(readFileSync(join(root, 'fixtures', f), 'utf8'));
  d.exec(`INSERT INTO sites (id, name, last_env_id, created_at) VALUES (1, '쇼핑몰', 1, 1); INSERT INTO test_suites (id, site_id, name, sort) VALUES (1, 1, '탐색', 1);
    INSERT INTO app_settings VALUES ('theme', 'github-light'), ('settings', '{"headed":false,"selfHealingEnabled":false}')`);
  d.prepare("INSERT INTO site_environments (id, site_id, kind, base_url, host) VALUES (1, 1, 'staging', ?, ?)").run(url, new URL(url).host);
  d.prepare("INSERT INTO test_runs VALUES (1, 1, 'staging', ?, 0, 'old', 'done', 1000, 2000)").run(url);
  CASES.forEach((c, i) => {
    d.prepare('INSERT INTO test_cases (id, suite_id, code, title, path, enabled, sort) VALUES (?, 1, ?, ?, ?, 1, ?)').run(i + 1, `TC-0${i + 1}`, c.title, c.path, i);
    for (const v of ['pc', 'mobile']) d.prepare('INSERT INTO cached_steps VALUES (?, ?, 1, ?, ?, 1000)').run(i + 1, v, specHash(c), JSON.stringify(STEPS[i]));
  });
  d.prepare("INSERT INTO run_results (id, run_id, case_id, case_code, case_title, viewport, status, summary, started_at, execution_mode, steps_json, duration_ms) VALUES (1, 1, 1, 'TC-01', ?, 'pc', 'passed', '예전 요약', 1000, 'cached', ?, 900)").run(CASES[0].title, JSON.stringify(oldSteps));
});

let app;
let page;
const problems = [];
const open = async () => {
  app = await _electron.launch({ executablePath, args: ['-r', join(import.meta.dirname, 'os-theme-hook.cjs'), desktop], env: { ...process.env, QA_E2E_OS: 'light', QA_PILOT_DATA_DIR: dataDir } });
  page = await app.firstWindow();
  page.setDefaultTimeout(20_000);
  page.on('pageerror', (e) => problems.push(e.message));
  // 지운 스크린샷을 읽는 요청의 404는 이 테스트가 일부러 만든 것이다.
  page.on('console', (m) => m.type() === 'error' && !m.location().url.startsWith('qa-shot:') && problems.push(m.text()));
  await page.getByText('등록된 1개 사이트의 최근 자동 검증 현황').waitFor();
};
const qa = (f, arg) => page.evaluate(f, arg);
const nav = (name) => page.getByRole('navigation').getByRole('button', { name }).click();
/** 실행이 끝날 때까지 기다리고 결과들을 돌려준다. 실패하면 앱이 그 리포트를 연다. */
const run = async (caseIds = [1], viewports = ['pc'], during) => {
  const { runId } = await qa(([c, v]) => window.qa.startRun({ siteId: 1, envId: 1, caseIds: c, viewports: v, headed: false }), [caseIds, viewports]);
  await during?.(runId);
  for (const end = Date.now() + 90_000; await qa(async (id) => (await window.qa.getRun({ runId: id })).status === 'running' || !!(await window.qa.getState()).run, runId); await page.waitForTimeout(100)) assert.ok(Date.now() < end, '실행이 끝나지 않았다');
  const results = await qa(async (id) => Promise.all((await window.qa.getRun({ runId: id })).results.map((r) => window.qa.getResult({ resultId: r.id }))), runId);
  for (const r of results) assert.deepEqual([r.llmCalls, r.executionMode], [0, 'cached'], '비교는 AI를 부르지 않아야 한다');
  return { runId, results, ids: results.map((r) => r.id) };
};
/** 케이스 상세의 '직전 비교' 줄 */
const bar = () => page.getByRole('group', { name: '직전 비교' });
/** 실행 전체의 비교 기준과 건수 */
const tools = () => page.getByRole('region', { name: '필터와 비교 기준' });
const summary = async (scope = tools()) => (await scope.getByRole('group', { name: '상태 변화 요약' }).innerText()).replace(/\s+/g, ' ');
/** 워크스페이스의 케이스 행에서 최근 결과를 연다. */
const openLatest = async (code, label) => {
  await nav(/쇼핑몰/);
  await page.locator('div', { has: page.getByRole('button', { name: `${code} 편집` }) }).last().getByRole('button', { name: `${label} · 보기` }).click();
  await page.getByRole('heading', { name: new RegExp(`^${code} ·`) }).waitFor();
  await verdict(label).waitFor();
};
/** 이미지가 실제로 디코딩되어 화면에 보이고, 기대한 실행의 파일인지 확인한다. */
const shown = async (alt, runId, width = 1440) => {
  const img = page.getByRole('img', { name: alt, exact: true });
  await img.waitFor();
  const got = await img.evaluate(async (i) => { await i.decode(); const r = i.getBoundingClientRect(); return { src: i.src, natural: i.naturalWidth, visible: i.checkVisibility() && r.width > 100 && r.height > 50 }; });
  assert.deepEqual([got.natural, got.visible, got.src.startsWith(`qa-shot://shot/${runId}/`)], [width, true, true], `${alt}: ${JSON.stringify(got)}`);
};
const pressed = (name) => page.getByRole('button', { name, exact: true });
const pick = (value) => tools().getByLabel('비교 기준').selectOption(String(value));
const info = () => page.getByRole('group', { name: '실행 정보' });
const verdict = (text) => info().getByText(text, { exact: true });
/** 변화 배지 */
const badge = (text) => bar().getByText(text, { exact: true });
const shot = async (name) => { await page.getByRole('alert').waitFor({ state: 'detached' }); await page.mouse.move(640, 5); await hiddenUserShot(page, join(shots, `${name}.png`)); };
/** 창을 가장 작게 줄여도 가로로 넘치거나 배지·버튼의 글자가 잘리지 않는지 확인한다. */
const narrow = async (name) => {
  const size = (w, h) => app.evaluate(({ BrowserWindow }, s) => BrowserWindow.getAllWindows()[0].setSize(...s), [w, h]);
  await size(940, 640);
  await page.waitForFunction(() => innerWidth < 960);
  const cut = await qa(() => [document.querySelector('main'), ...document.querySelectorAll('main .badge, main .tag, main .delta, main .chip, main .btn, main section, main figure')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.innerText.slice(0, 60)));
  await shot(name);
  await size(1280, 840);
  await page.waitForFunction(() => innerWidth > 1200);
  assert.deepEqual(cut, [], '좁은 창에서 넘치는 곳이 없어야 한다');
};
const themes = async (name) => {
  if (!process.env.QA_PILOT_SHOT_DIR) return;
  await page.getByRole('alert').waitFor({ state: 'detached' });
  for (const theme of ['catppuccin-latte', 'warm-sand', 'github-dark', 'monokai', 'crimson-graphite', 'github-light']) {
    await qa((t) => { document.documentElement.dataset.theme = t; }, theme);
    await page.waitForTimeout(300);
    await hiddenUserShot(page, join(process.env.QA_PILOT_SHOT_DIR, `${name}-${theme}.png`));
  }
};

try {
  await open();
  // 1. 과거 DB
  assert.equal(db((d) => d.prepare('PRAGMA user_version').get().user_version), 4);
  await openLatest('TC-01', '통과');
  await badge('신규').waitFor();
  await bar().getByText('비교 기준 없음 (첫 실행)').waitFor();
  await page.getByText('스크린샷 파일이 없습니다. 지워졌거나 옮겨졌을 수 있습니다.').waitFor();
  assert.equal(await page.getByRole('img').count(), 0, '깨진 이미지를 보이면 안 된다');
  const one = await run();
  assert.deepEqual([one.results[0].status, one.results[0].apiCount], ['passed', 3]);
  await openLatest('TC-01', '통과');
  await bar().getByText('API 3회 · 비교 불가 (기준 실행에 횟수 기록이 없습니다)').waitFor();
  assert.equal(await summary(), '신규 실패 0건 지속 실패 0건');
  await badge('통과 유지').waitFor();
  for (const label of ['신규', '신규 실패', '통과 전환', '지속 실패']) assert.equal(await badge(label).count(), 0, '통과를 유지하면 배지가 없어야 한다');
  await page.getByText('Step 3 스크린샷').waitFor();
  await page.getByText('스크린샷 파일이 없습니다. 지워졌거나 옮겨졌을 수 있습니다.').waitFor();
  await shown('Step 3 화면', one.runId);
  ok('v3 DB: 과거 결과는 신규, 횟수는 비교 불가, 없는 파일은 안내 문구, 통과 리포트는 마지막 스텝부터');

  // 2. 신규 실패
  Object.assign(look, BAD);
  const two = await run();
  assert.deepEqual([two.results[0].status, two.results[0].apiCount], ['failed', 12]);
  await verdict('실패').waitFor();
  await badge('신규 실패').waitFor();
  await verdict('캐시 0토큰').waitFor();
  await info().getByText('3스텝 · LLM 0회').waitFor();
  assert.equal(await summary(), '신규 실패 1건 지속 실패 0건');
  await bar().getByText('통과 → 실패').waitFor();
  await bar().getByText('API 3회 → 12회 (+9)').waitFor();
  await bar().getByText('API 급증').waitFor();
  assert.match(await bar().innerText(), /소요 \d+\.\ds → \d+\.\ds \(\+\d+\.\ds\)/);
  await bar().getByText('새 오류 2종', { exact: true }).waitFor();
  await bar().getByText('기존 오류 1종 · 사라진 오류 0종').waitFor();
  await page.getByRole('tab', { name: 'Network 오류 (2) · 새 오류 1건' }).waitFor();
  const lines = page.getByRole('tabpanel').locator('div.break-all');
  assert.match(await lines.filter({ hasText: '/api/stock/' }).first().innerText(), /^새 오류/);
  assert.match(await lines.filter({ hasText: '/api/legacy/' }).first().innerText(), /^기존 오류/);
  await page.getByRole('tab', { name: 'Console 에러 (1) · 새 오류 1건' }).waitFor();
  ok('신규 실패: 배지와 요약, API 3회 → 12회 급증, 새 500·콘솔 오류를 기존 404와 구분');

  await page.getByText('Step 3 스크린샷').waitFor();
  assert.equal(await pressed('나란히 보기').getAttribute('aria-pressed'), 'true');
  await shown('이전 Step 3 화면', one.runId);
  await shown('Step 3 화면', two.runId);
  await shot('8-compare-side');
  await themes('compare-report');
  await narrow('8h-compare-narrow');
  await pressed('이전/현재 전환').click();
  await shown('Step 3 화면', two.runId);
  assert.equal(await page.getByRole('img', { name: /^이전/ }).count(), 0);
  await pressed('이전').click();
  await shown('이전 Step 3 화면', one.runId);
  assert.equal(await page.getByRole('img').count(), 1);
  await shot('8b-compare-toggle');
  await page.getByRole('list', { name: '스텝 타임라인' }).getByRole('button').nth(1).click();
  await shown('이전 Step 2 화면', one.runId);
  await pressed('나란히 보기').click();
  await shown('Step 2 화면', two.runId);
  ok('같은 스텝의 이전·현재 화면을 나란히 보기와 전환으로 실제 표시');

  // 3. 통과 전환과 기준 바꾸기
  Object.assign(look, GOOD);
  const three = await run();
  await nav(/쇼핑몰/);
  const changes = page.getByRole('region', { name: '최근 결과의 변화' });
  assert.equal(await summary(changes), '신규 실패 0건 통과 전환 1건 지속 실패 0건');
  await page.getByRole('button', { name: 'TC-01 통과 전환' }).click();
  await badge('통과 전환').waitFor();
  assert.equal(await summary(), '신규 실패 0건 지속 실패 0건');
  await tools().getByRole('button', { name: '통과 전환 (1)' }).waitFor();
  await bar().getByText('기존 오류 1종 · 사라진 오류 2종').waitFor();
  await bar().getByText('API 12회 → 3회 (-9)').waitFor();
  assert.equal(await bar().getByText('API 급증').count(), 0);
  const options = await tools().getByLabel('비교 기준').locator('option').allInnerTexts();
  assert.deepEqual(options.map((o) => o.replace(/\d{4}\..*? · /, '')), ['자동 (케이스별 직전 완료 결과)', '0/1 통과', '✅ 1/1 전부 통과', '✅ 1/1 전부 통과']);
  await pick(one.runId);
  await badge('통과 전환').waitFor({ state: 'detached' });
  await shown('이전 Step 3 화면', one.runId);
  await bar().getByText('API 3회 → 3회 (변화 없음)').waitFor();
  await pick('');
  await badge('통과 전환').waitFor();
  await shown('이전 Step 3 화면', two.runId);
  ok('통과 전환, 드롭다운으로 기준을 바꾸면 배지·횟수·이전 화면이 함께 바뀜');

  // 4. 여러 케이스: 지속 실패, 신규, 비교 대상 없음
  Object.assign(look, BAD);
  await run();
  const five = await run([1, 2]);
  await badge('지속 실패').waitFor();
  assert.equal(await summary(), '신규 실패 0건 지속 실패 1건');
  const chip = (code) => page.getByRole('list', { name: '이 실행의 케이스' }).getByRole('button', { name: code });
  for (const text of ['통과', '신규']) await chip('TC-02').getByText(text, { exact: true }).waitFor();
  await pick(three.runId);
  await badge('신규 실패').waitFor();
  await chip('TC-02').click();
  await badge('비교 대상 없음').waitFor();
  assert.equal(await tools().getByLabel('비교 기준').inputValue(), String(three.runId), '같은 실행의 다른 케이스에서는 고른 기준을 유지해야 한다');
  await bar().getByText('고른 실행에는 이 케이스·화면 크기의 완료 결과가 없습니다.').waitFor();
  assert.equal(await summary(), '신규 실패 1건 지속 실패 0건');
  await shot('8c-compare-none');
  await page.getByRole('button', { name: /0\/1 통과/ }).first().click();
  await badge('신규 실패').waitFor();
  assert.equal(await tools().getByLabel('비교 기준').inputValue(), '', '다른 실행을 열면 자동으로 돌아가야 한다');
  const refuse = (baselineRunId) => qa(([r, b]) => window.qa.getComparison({ resultId: r, baselineRunId: b }).then(() => null, (e) => e.message), [three.ids[0], baselineRunId]);
  for (const id of [three.runId, five.runId, 999]) assert.match(await refuse(id), /비교 기준으로 쓸 수 없는 실행입니다/);
  for (const id of ['1', -1, 1.5, undefined]) assert.match(await refuse(id), /잘못된 요청입니다/);
  ok('지속 실패·신규·비교 대상 없음, 고른 기준은 같은 실행에서만 유지, 이후 실행과 잘못된 값은 거부');
  await nav(/쇼핑몰/);
  await page.getByRole('button', { name: 'TC-01 지속 실패' }).waitFor();
  await page.getByRole('button', { name: 'TC-02 신규' }).waitFor();
  assert.equal(await summary(changes), '신규 실패 0건 통과 전환 0건 지속 실패 1건');
  await shot('8d-compare-workspace');
  await themes('compare-workspace');
  await narrow('8i-compare-workspace-narrow');

  // 5. 취소된 실행에서 먼저 완료한 결과가 기준
  Object.assign(look, GOOD);
  stall = 2; // 둘째 케이스의 시작 페이지에서 멈춘다
  const latest = () => qa(async () => (await window.qa.getSite({ siteId: 1 })).suites[0].cases.map((c) => c.latest));
  const stopped = await run([1, 2], ['pc'], async (runId) => {
    for (const end = Date.now() + 30_000; stall > 0; await page.waitForTimeout(50)) assert.ok(Date.now() < end, '둘째 케이스를 시작하지 않았다');
    const [first] = await latest();
    const { status, results } = await qa((id) => window.qa.getRun({ runId: id }), runId);
    assert.deepEqual([status, first.id, first.change.kind], ['running', results[0].id, 'now_passing'], '실행 중에도 끝난 케이스는 최근 결과로 보여야 한다');
    await qa(() => window.qa.cancelRun());
  });
  stall = Infinity;
  assert.deepEqual(stopped.results.map((r) => r.status), ['passed', 'cancelled']);
  Object.assign(look, BAD);
  const six = await run();
  await badge('신규 실패').waitFor();
  await bar().getByText('중단된 실행', { exact: true }).waitFor();
  await shown('이전 Step 3 화면', stopped.runId);
  const compared = await qa((r) => window.qa.getComparison({ resultId: r, baselineRunId: null }), six.ids[0]);
  assert.deepEqual([compared.baseline.runId, compared.baseline.runCancelled, compared.runs.some((r) => r.runId === stopped.runId)], [stopped.runId, true, false]);
  assert.deepEqual((await latest())[0].change, { kind: 'new_failure', resultId: six.ids[0], viewport: 'pc', envKind: 'staging', baselineAt: compared.baseline.startedAt }, '워크스페이스와 리포트의 기준이 같아야 한다');
  await narrow('8j-compare-cancelled');
  await pick(one.runId);
  await bar().getByText('중단된 실행', { exact: true }).waitFor({ state: 'detached' });
  await pick('');
  await bar().getByText('중단된 실행', { exact: true }).waitFor();
  ok('취소된 실행의 완료 결과가 자동 기준이면 "중단된 실행" 표시, 선택 목록에는 없음, 워크스페이스와 같은 기준');

  // 실행 방식 이름. 복구에 실패한 캐시 실행은 0토큰이 아니다.
  const reopen = async (match) => { await nav(/쇼핑몰/); await nav(/최근 실행 리포트/); if (match) await match(); };
  const mode = (id, name, calls) => db((d) => d.prepare('UPDATE run_results SET execution_mode = ?, llm_calls = ? WHERE id = ?').run(name, calls, id));
  for (const [before, now, text] of [[['cached', 1], ['ai', 2], '캐시 + AI 복구 시도 → AI 실행'], [['ai', 2], ['cached', 1], 'AI 실행 → 캐시 + AI 복구 시도'], [['ai', 2], ['cached', 0], 'AI 실행 → 캐시 0토큰']]) {
    mode(stopped.ids[0], ...before);
    mode(six.ids[0], ...now);
    await reopen(() => bar().getByText(`실행 방식이 다릅니다 (${text})`).waitFor());
  }
  ok('실행 방식 이름: 복구에 실패한 캐시 실행은 기준과 현재 모두 "캐시 + AI 복구 시도"');

  // 6. 모바일
  Object.assign(look, GOOD);
  const mobileOne = await run([1], ['mobile']);
  Object.assign(look, BAD);
  const mobileTwo = await run([1], ['mobile']);
  await badge('신규 실패').waitFor();
  await shown('이전 Step 3 화면', mobileOne.runId, 780);
  await shown('Step 3 화면', mobileTwo.runId, 780);
  await shot('8e-compare-mobile');
  ok('모바일은 모바일 결과하고만 비교하고 세로 화면을 나란히 표시');

  // 7. 없는 파일, 맞는 스텝이 없는 기준, 도중에 실패한 스텝
  const dir = (r) => join(dataDir, 'runs', String(r.runId), String(r.ids[0]));
  renameSync(join(dir(mobileOne), 'step-03.jpg'), join(dir(mobileOne), 'gone.jpg'));
  await page.getByRole('list', { name: '스텝 타임라인' }).getByRole('button').nth(1).click();
  await shown('이전 Step 2 화면', mobileOne.runId, 780);
  const steps = (r, f) => db((d) => { const s = JSON.parse(d.prepare('SELECT steps_json FROM run_results WHERE id = ?').get(r.ids[0]).steps_json); d.prepare('UPDATE run_results SET steps_json = ? WHERE id = ?').run(JSON.stringify(f(s)), r.ids[0]); });
  steps(mobileOne, (s) => s.slice(0, 2));
  steps(mobileTwo, (s) => [s[0], { ...s[1], status: 'error', error: '일부러 만든 실패' }, { ...s[2], status: 'ok' }]);
  await qa(() => location.reload());
  await page.getByText('등록된 1개 사이트의 최근 자동 검증 현황').waitFor();
  await reopen(() => page.getByText('Step 2 스크린샷').waitFor());
  await page.getByRole('list', { name: '스텝 타임라인' }).getByRole('button').nth(2).click();
  await page.getByText('기준 실행에 맞는 스텝이 없어 마지막 스텝(2. 첫 상품 링크 클릭)과 비교합니다.').waitFor();
  await shown('이전 Step 2 화면', mobileOne.runId, 780);
  await bar().getByText('스텝 수가 다릅니다 (기준 2스텝, 이번 3스텝).').waitFor();
  await shot('8f-compare-last-step');
  ok('실패 리포트는 실패한 스텝부터, 맞는 스텝이 없으면 마지막 스텝과 비교하고 화면에 밝힘');
  renameSync(join(dir(mobileTwo), 'step-02.jpg'), join(dir(mobileTwo), 'gone.jpg'));
  renameSync(join(dir(mobileOne), 'step-02.jpg'), join(dir(mobileOne), 'gone2.jpg'));
  await qa(() => location.reload());
  await page.getByText('등록된 1개 사이트의 최근 자동 검증 현황').waitFor();
  await reopen(() => page.getByText('Step 2 스크린샷').waitFor());
  const missing = page.getByText('스크린샷 파일이 없습니다. 지워졌거나 옮겨졌을 수 있습니다.');
  await missing.nth(1).waitFor();
  assert.deepEqual([await missing.count(), await page.getByRole('img').count()], [2, 0]);
  await shot('8g-compare-missing');
  ok('기준과 현재의 스크린샷 파일이 모두 없으면 각각 안내 문구');

  // 8. 깨진 기록과 삭제된 케이스
  db((d) => d.prepare("UPDATE run_results SET diagnostics_json = '{깨짐', steps_json = 'null' WHERE id = ?").run(mobileOne.ids[0]));
  await reopen();
  await bar().getByText('저장된 진단 기록을 읽을 수 없어 오류를 비교하지 못했습니다.').waitFor();
  await page.getByText('기준 실행에 기록된 스텝이 없어 화면을 비교할 수 없습니다.').waitFor();
  db((d) => d.prepare("UPDATE run_results SET diagnostics_json = '{깨짐', steps_json = 'null' WHERE id = ?").run(mobileTwo.ids[0]));
  await reopen();
  await page.getByText('저장된 기록 일부를 읽을 수 없어 그 부분을 빼고 보여 줍니다.').waitFor();
  await page.getByText('기록된 스텝이 없습니다.').waitFor();
  await qa(() => window.qa.deleteCase({ caseId: 1 }));
  await reopen();
  await bar().getByText('삭제된 케이스라 비교할 이전 결과를 찾을 수 없습니다.').waitFor();
  await badge('비교 대상 없음').waitFor();
  ok('깨진 JSON과 삭제된 케이스가 있어도 리포트가 열리고 이유를 표시');

  // 9. 이전(v3→v4)을 다시 적용
  await app.close();
  const saved = () => db((d) => JSON.stringify(d.prepare('SELECT * FROM run_results ORDER BY id').all()));
  const before = saved();
  db((d) => d.exec('PRAGMA user_version = 3'));
  await open();
  assert.deepEqual([db((d) => d.prepare('PRAGMA user_version').get().user_version), saved()], [4, before]);
  ok('이전(v3→v4)을 다시 적용해도 결과가 그대로');
  assert.deepEqual(problems, [], 'renderer 오류가 없어야 한다');
  console.log('회귀 비교 E2E 통과');
} catch (e) {
  console.error(e);
  if (app) await dumpRun(app);
  await page?.screenshot({ path: join(shots, 'compare-failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  await app?.close().catch(() => {});
  await new Promise((r) => { server.closeAllConnections(); server.close(r); });
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
