// 스텝 캐시를 실제 Electron 앱으로 확인한다: v0.1 DB 이전 → 캐시 생성 → 0토큰 재실행 → 강제 AI → 문구 수정 무효화 → 요소 변경 실패 → PC·모바일 분리 → 잔존 데이터 검증 불가 → 첫 화면만 보는 케이스.
// 자가복구는 끄고 확인한다(켠 상태는 e2e-heal.mjs). 모의 LLM과 이 파일의 작은 사이트만 쓰고, 임시 데이터 폴더를 지우고 끝난다.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { _electron } from 'playwright';
import { listen } from '../fixtures/listen.mjs';
import { startMockLlm } from '../fixtures/mock-llm.mjs';
import { dumpRun } from './dump-run.mjs';
import { hiddenUserShot } from './hide-user.mjs';

const root = join(import.meta.dirname, '..');
const desktop = join(root, 'packages/desktop');
const shots = join(root, '.artifacts/screenshots');
const dataDir = mkdtempSync(join(tmpdir(), 'qa-pilot-e2e-cache-'));
const dbFile = join(dataDir, 'qa-pilot.sqlite');
const KEY = 'test-only-key-0123456789';

// 링크 이름과 상세 제목을 바꿀 수 있는 상품 사이트. Local과 Prod 두 곳에 띄운다.
const look = { title: '상품', link: '상품 1', heading: '상품 상세' };
// 데이터가 서버에 쌓이는 지출 화면. broken이면 추가를 눌러도 아무 일도 하지 않는다.
const ledger = { items: [], broken: false };
const LEDGER = `<!doctype html><html lang="ko"><title>가계부</title><style>body{font:16px "Malgun Gothic";margin:40px}</style><h1>가계부</h1>
<label>항목명 <input id="t"></label> <label>금액 <input id="a"></label> <button id="b">지출 추가</button><ul id="list"></ul>
<script>const load = async () => { list.innerHTML = (await (await fetch('/api/ledger')).json()).map((i) => '<li>' + i + '</li>').join(''); };
b.onclick = async () => { await fetch('/api/ledger', { method: 'POST', body: t.value + ' · ' + Number(a.value).toLocaleString('ko-KR') + '원' }); load(); }; load();</script></html>`;
const serve = async () => {
  const server = createServer(async (req, res) => {
    if (req.url === '/api/ledger') {
      let body = '';
      for await (const c of req) body += c;
      if (body && !ledger.broken) ledger.items.push(body);
      return res.end(JSON.stringify(ledger.items));
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (req.url === '/ledger') return res.end(LEDGER);
    const detail = req.url.startsWith('/product/');
    res.end(`<!doctype html><html lang="ko"><title>쇼핑몰</title><style>body{font:16px "Malgun Gothic";margin:40px}</style><h1>${detail ? look.heading : look.title}</h1>${detail ? '<p>따뜻한 머그컵 · 12,000원</p>' : `<p><a href="/product/1">${look.link}</a></p><p><a href="/product/2">상품 2</a></p>`}</html>`);
  });
  return { url: `http://127.0.0.1:${await listen(server)}/`, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
};
const [local, prod] = await Promise.all([serve(), serve()]);
const llm = await startMockLlm();
const executablePath = createRequire(join(desktop, 'package.json'))('electron');
const launch = () => _electron.launch({ executablePath, args: ['-r', join(import.meta.dirname, 'os-theme-hook.cjs'), desktop], env: { ...process.env, QA_E2E_OS: 'light', QA_PILOT_DATA_DIR: dataDir } });
const db = (f) => { const d = new DatabaseSync(dbFile); try { return f(d); } finally { d.close(); } };
const row = (caseId = 1) => db((d) => d.prepare('SELECT * FROM cached_steps WHERE case_id = ?').get(caseId));

// v0.1이 남긴 데이터
mkdirSync(dataDir, { recursive: true });
db((d) => {
  d.exec(readFileSync(join(root, 'fixtures/v0.1-schema.sql'), 'utf8'));
  d.prepare("INSERT INTO sites (id, name, last_env_id, created_at) VALUES (1, '쇼핑몰', 1, 1)").run();
  d.prepare("INSERT INTO site_environments (id, site_id, kind, base_url, host) VALUES (1, 1, 'local', ?, ?), (2, 1, 'prod', ?, ?)").run(local.url, new URL(local.url).host, prod.url, new URL(prod.url).host);
  d.exec(`INSERT INTO test_suites (id, site_id, name, sort) VALUES (1, 1, '탐색', 1);
    INSERT INTO test_cases (id, suite_id, code, title, path, enabled, sort) VALUES (1, 1, 'TC-01', '상품 목록에서 상세로 이동', '/products', 1, 1), (2, 1, 'TC-02', '로그인하면 내 정보가 보인다', '', 0, 2);
    INSERT INTO test_runs VALUES (1, 1, 'local', 'http://127.0.0.1/', 0, 'old-model', 'done', 1000, 2000);
    INSERT INTO run_results (id, run_id, case_id, case_code, case_title, viewport, status, summary, started_at) VALUES (1, 1, 1, 'TC-01', '상품 목록에서 상세로 이동', 'pc', 'passed', '예전 요약', 1000);
    INSERT INTO app_settings VALUES ('theme', 'github-light')`);
});

let app;
const ok = (msg) => console.log(`  ✓ ${msg}`);
try {
  app = await launch();
  const page = await app.firstWindow();
  page.setDefaultTimeout(20_000);
  const problems = [];
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
  const shot = async (name) => { await page.mouse.move(640, 5); await hiddenUserShot(page, join(shots, `${name}.png`)); };
  const nav = (name) => page.getByRole('navigation').getByRole('button', { name });
  const badge = (code, state) => page.getByRole('button', { name: `${code} ${state}` });
  const lane = page.getByRole('group', { name: '실행 정보' });
  const qa = (f, arg) => page.evaluate(f, arg);
  const openSite = () => nav(/쇼핑몰/).click();
  /** 실행을 시작하고 끝난 결과를 돌려준다. */
  const finished = async (start) => {
    const before = llm.requests.length;
    const last = (await qa(() => window.qa.listRuns()))[0].id;
    await start();
    // waitForFunction은 비동기 조건의 결과를 기다리지 않으므로 직접 되묻는다.
    for (const end = Date.now() + 60_000; ; await page.waitForTimeout(100)) {
      if (await qa(async (n) => { const [r] = await window.qa.listRuns(); return r.id > n && r.status !== 'running' && !(await window.qa.getState()).run; }, last)) break;
      assert.ok(Date.now() < end, '실행이 끝나지 않았다');
    }
    const run = (await qa(() => window.qa.listRuns()))[0];
    const results = await Promise.all(run.results.map((r) => qa((id) => window.qa.getResult({ resultId: id }), r.id)));
    assert.ok(results.length, '실행이 결과 없이 끝났다');
    return { run, results, llmCalls: llm.requests.length - before };
  };
  const click = (name) => finished(() => page.getByRole('button', { name }).click());

  // 1. v0.1 DB 이전
  await page.getByText('등록된 1개 사이트의 최근 자동 검증 현황').waitFor();
  const old = await qa(() => window.qa.getResult({ resultId: 1 }));
  assert.deepEqual([old.summary, old.executionMode, old.status], ['예전 요약', 'ai', 'passed']);
  assert.equal(db((d) => d.prepare('PRAGMA user_version').get().user_version), 4);
  assert.equal(db((d) => d.prepare('SELECT COUNT(*) n FROM test_cases').get().n), 2);
  await nav(/최근 실행 리포트/).click();
  await lane.getByText('AI 실행', { exact: true }).waitFor();
  await lane.getByText('0스텝 · LLM 0회').waitFor();
  await openSite();
  await badge('TC-01', '캐시 없음').waitFor();
  ok('v0.1 DB: 사이트·케이스·결과 유지, 과거 결과는 AI 실행, 캐시 없음');

  // 2. 캐시 생성
  await qa(async ([url, key]) => {
    const { settings } = await window.qa.getState();
    await window.qa.saveSettings({ ...settings, provider: 'openai', openaiBaseUrl: url, headed: false, selfHealingEnabled: false, models: { ...settings.models, openai: { run: 'mock-model', draft: 'mock-draft' } } });
    await window.qa.setApiKey({ provider: 'openai', key });
  }, [llm.url, KEY]);
  await page.getByLabel(/Headed/).uncheck();
  const first = await click(/선택 실행 \(1\)/);
  assert.deepEqual([first.results[0].status, first.results[0].executionMode, first.llmCalls], ['passed', 'ai', 2]);
  await badge('TC-01', '캐시 0토큰').click();
  const panel = page.getByRole('region', { name: 'TC-01 캐시' });
  await panel.getByText(/link "상품 1"/).waitFor();
  await page.getByText('실행이 끝났습니다.').waitFor({ state: 'detached' });
  await shot('6-cache-workspace');
  if (process.env.QA_PILOT_SHOT_DIR) {
    for (const theme of ['catppuccin-latte', 'warm-sand', 'github-dark', 'monokai', 'crimson-graphite', 'github-light']) {
      await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
      await page.waitForTimeout(300);
      await hiddenUserShot(page, join(process.env.QA_PILOT_SHOT_DIR, `cache-${theme}.png`));
    }
  }
  await panel.getByRole('button', { name: 'JSON 보기' }).click();
  await panel.getByText(/"relativePath": "\/products"/).waitFor();
  const created = row();
  assert.deepEqual([created.viewport, created.format_version], ['pc', 1]);
  assert.ok(!created.steps_json.includes('127.0.0.1') && !created.steps_json.includes('ref='));
  ok(`AI 실행 통과(LLM 2회) → 스텝 ${JSON.parse(created.steps_json).length}개 저장, 미리보기·JSON 표시`);

  // 3. 0토큰 재실행: 키를 지우고 다른 환경(Prod)에서
  await qa(() => window.qa.setApiKey({ provider: 'openai', key: '' }));
  await qa(async () => { const { settings } = await window.qa.getState(); await window.qa.saveSettings({ ...settings, provider: 'anthropic' }); });
  await page.getByText('API (Claude) · API Key 필요').waitFor();
  await page.getByLabel('환경').selectOption('2');
  const second = await click(/선택 실행 \(1\)/);
  assert.deepEqual([second.results[0].status, second.results[0].executionMode, second.results[0].llmCalls, second.results[0].inputTokens, second.llmCalls], ['passed', 'cached', 0, 0, 0]);
  assert.equal(second.run.model, '캐시 (AI 호출 없음)');
  assert.ok(second.results[0].steps.every((s) => s.url.startsWith(prod.url) && s.screenshot));
  await page.getByRole('button', { name: '통과 · 보기' }).click();
  await lane.getByText('캐시 0토큰', { exact: true }).waitFor();
  await lane.getByText('4스텝 · LLM 0회').waitFor();
  await page.getByRole('tab', { name: '실행 스텝 (4)' }).click();
  await page.getByRole('tabpanel').getByText('assert_text_visible').waitFor();
  await page.locator('img[alt^="Step"]').evaluate((i) => i.decode());
  await page.getByText('실행이 끝났습니다.').waitFor({ state: 'detached' });
  await shot('6b-cache-report');
  ok('API Key 없이 Prod 주소에서 LLM 0회로 통과, 리포트에 캐시 0토큰과 실행 스텝');

  // 4. 캐시 있는 케이스와 없는 케이스를 섞어 실행 (연결 없음)
  await openSite();
  await page.getByLabel(/TC-02/).first().check();
  await badge('TC-01', '캐시 0토큰').waitFor(); // 선택을 바꿔도 캐시는 그대로다
  const mixed = await click(/선택 실행 \(2\)/);
  assert.deepEqual(mixed.results.map((r) => [r.status, r.executionMode]), [['passed', 'cached'], ['error', 'ai']]);
  assert.match(mixed.results[1].summary, /연결할 수 없습니다.*API Key/);
  assert.equal(mixed.llmCalls, 0);
  await openSite();
  await page.getByLabel(/TC-02/).first().uncheck();
  const refused = await qa(() => window.qa.startRun({ siteId: 1, envId: 1, caseIds: [1], viewports: ['pc'], headed: false, forceAi: true }).then(() => '시작됨', (e) => e.message));
  assert.match(refused, /API Key/);
  ok('섞인 실행: 캐시 케이스는 통과, 나머지는 연결 안내. 강제 AI는 연결 없이 시작되지 않음');

  // 5. 강제 AI
  await qa(async ([url, key]) => { const { settings } = await window.qa.getState(); await window.qa.saveSettings({ ...settings, provider: 'openai', openaiBaseUrl: url }); await window.qa.setApiKey({ provider: 'openai', key }); }, [llm.url, KEY]);
  await badge('TC-01', '캐시 0토큰').click();
  const forced = await click('AI로 강제 재실행');
  assert.deepEqual([forced.results[0].status, forced.results[0].executionMode, forced.llmCalls], ['passed', 'ai', 2]);
  const renewed = row();
  assert.ok(renewed.updated_at > created.updated_at, '새 캐시로 덮어써야 한다');
  look.heading = '점검 중';
  const forcedFail = await click('AI로 강제 재실행');
  assert.deepEqual([forcedFail.results[0].status, forcedFail.results[0].executionMode], ['failed', 'ai']);
  assert.deepEqual(row(), renewed, '실패한 강제 실행은 캐시를 건드리지 않아야 한다');
  look.heading = '상품 상세';
  ok('강제 AI: 통과하면 덮어쓰고, 실패하면 기존 캐시 유지');

  // 6. 요소 변경
  look.link = '머그컵';
  await openSite();
  const broken = await click(/선택 실행 \(1\)/);
  assert.deepEqual([broken.results[0].status, broken.results[0].executionMode, broken.llmCalls], ['failed', 'cached', 0]);
  assert.match(broken.results[0].summary, /2번 스텝.*찾지 못했습니다: link "상품 1"/);
  assert.deepEqual(row(), renewed, '실패해도 캐시를 지우지 않아야 한다');
  await page.getByRole('heading', { name: /^TC-01 ·/ }).waitFor();
  await lane.getByText('실패', { exact: true }).waitFor();
  await page.getByRole('tab', { name: '실행 스텝 (2)' }).click();
  await page.locator('img[alt^="Step"]').evaluate((i) => i.decode());
  await shot('6c-cache-failed');
  look.link = '상품 1';
  ok('요소 변경: 2번 스텝과 원인을 남기고 실패, LLM 0회, 캐시 유지');

  // 7. 문구 수정
  await openSite();
  await page.getByRole('button', { name: 'TC-01 편집' }).click();
  await page.getByLabel('검증할 내용').fill('상품 목록에서 상품 상세로 이동한다');
  await page.getByRole('dialog').getByRole('button', { name: '저장' }).click();
  await badge('TC-01', '캐시 없음').click();
  await page.getByText('케이스 내용이 바뀌어 이전 캐시를 쓰지 않습니다.').waitFor();
  await shot('6d-cache-invalidated');
  const edited = await click(/선택 실행 \(1\)/);
  assert.deepEqual([edited.results[0].executionMode, edited.llmCalls], ['ai', 2]);
  await badge('TC-01', '캐시 0토큰').waitFor();
  assert.notEqual(row().spec_hash, renewed.spec_hash);
  ok('문구 수정 → 캐시 없음 → AI로 다시 실행해 새 캐시 저장');

  // 8. PC와 모바일은 캐시를 따로 둔다
  const both = () => finished(() => qa(() => window.qa.startRun({ siteId: 1, envId: 1, caseIds: [1], viewports: ['pc', 'mobile'], headed: false })));
  const modes = (x) => x.results.map((r) => [r.viewport, r.status, r.executionMode]);
  const pcRow = row();
  const half = await both();
  assert.deepEqual([modes(half), half.llmCalls], [[['pc', 'passed', 'cached'], ['mobile', 'passed', 'ai']], 2]);
  const full = await both();
  assert.deepEqual([modes(full), full.llmCalls], [[['pc', 'passed', 'cached'], ['mobile', 'passed', 'cached']], 0]);
  assert.deepEqual(db((d) => d.prepare('SELECT viewport FROM cached_steps WHERE case_id = 1 ORDER BY viewport').all().map((r) => r.viewport)), ['mobile', 'pc']);
  assert.deepEqual(db((d) => d.prepare("SELECT * FROM cached_steps WHERE case_id = 1 AND viewport = 'pc'").get()), pcRow, '모바일 실행이 PC 캐시를 바꾸면 안 된다');
  ok('PC만 캐시 → PC는 캐시, 모바일은 AI로 실행 → 다음에는 둘 다 캐시, 저장은 뷰포트별로 분리');

  // 9. 이전 실행의 데이터가 남아 판별할 수 없는 재실행
  await qa(async () => {
    await window.qa.addCase({ siteId: 1, suiteId: 1, title: '지출 항목 추가' });
    const c = (await window.qa.getSite({ siteId: 1 })).suites[0].cases.at(-1);
    await window.qa.updateCase({ caseId: c.id, title: c.title, steps: '', expected: '', path: '/ledger' });
  });
  const ledgerRun = (forceAi = false) => finished(() => qa((f) => window.qa.startRun({ siteId: 1, envId: 1, caseIds: [3], viewports: ['pc'], headed: false, forceAi: f }), forceAi));
  assert.equal((await ledgerRun()).results[0].status, 'passed');
  const ledgerRow = row(3);
  ledger.items = [];
  const clean = await ledgerRun();
  assert.deepEqual([clean.results[0].status, clean.results[0].executionMode, clean.llmCalls], ['passed', 'cached', 0]);
  const stat = () => qa(async () => { const s = (await window.qa.getState()).sites[0]; return [s.passed, s.executed]; });
  const [passedBefore, executed] = await stat();
  ledger.broken = true;
  const stale = await ledgerRun();
  const why = '첫 조작 전부터 통과 근거가 이미 모두 충족되어 있어 기능 동작 여부를 판별할 수 없습니다.';
  assert.deepEqual([stale.results[0].status, stale.results[0].executionMode, stale.llmCalls], ['blocked', 'cached', 0]);
  assert.ok(stale.results[0].summary.startsWith(why));
  assert.deepEqual(row(3), ledgerRow, '차단돼도 캐시를 지우지 않아야 한다');
  assert.deepEqual(await stat(), [passedBefore - 1, executed], '통과로 세지 않아야 한다');
  await lane.getByText('검증 불가', { exact: true }).waitFor();
  await page.getByText(`실행 요약: ${why}`).waitFor();
  await page.getByText('0/1 통과').first().waitFor();
  await page.locator('img[alt^="Step"]').evaluate((i) => i.decode());
  await page.getByText('실행이 끝났습니다.').waitFor({ state: 'detached' });
  await shot('6e-cache-blocked');
  await nav(/통합 대시보드/).click();
  await page.getByRole('region', { name: '실패 · 회귀 확인' }).getByRole('listitem').filter({ hasText: '지출 항목 추가' }).getByText(/^첫 조작 전부터/).waitFor();
  await page.getByText(`${passedBefore - 1}/${executed} 통과`).first().waitFor();
  await openSite();
  await page.getByRole('button', { name: '검증 불가 · 보기' }).waitFor();
  ok('잔존 데이터 + 고장난 추가: 검증 불가, LLM 0회, 캐시 유지, 통과율·대시보드·리포트에 반영');

  // 강제 AI가 통과했지만 새 캐시를 만들 수 없는 경우
  const kept = await ledgerRun(true);
  assert.deepEqual([kept.results[0].status, kept.results[0].executionMode], ['passed', 'ai']);
  assert.deepEqual(row(3), ledgerRow);
  await nav(/최근 실행 리포트/).click();
  await page.getByText('캐시 미저장: 첫 화면부터 이미 참인 검증뿐입니다.').waitFor();
  await openSite();
  await page.getByRole('button', { name: /^\S+ 캐시 0토큰$/ }).last().click();
  await page.getByText('캐시 미저장: 첫 화면부터 이미 참인 검증뿐입니다. 이전 캐시를 계속 씁니다.').waitFor();
  await qa(() => window.qa.deleteCase({ caseId: 3 }));
  ok('강제 AI가 새 캐시를 못 만들면 기존 캐시를 유지하고 "캐시 미저장"으로 표시');

  // 10. 조작 없이 첫 화면만 확인하는 케이스
  await qa(async () => {
    await window.qa.addCase({ siteId: 1, suiteId: 1, title: '메인 화면에 상품 제목이 보인다' });
  });
  const mainId = await qa(async () => (await window.qa.getSite({ siteId: 1 })).suites[0].cases.at(-1).id);
  const mainRun = () => finished(() => qa((id) => window.qa.startRun({ siteId: 1, envId: 1, caseIds: [id], viewports: ['pc'], headed: false }), mainId));
  const mainBadge = (state) => page.getByRole('button', { name: new RegExp(`^\\S+ ${state}$`) }).last();
  await openSite();
  await mainBadge('캐시 없음').waitFor();
  const mainAi = await mainRun();
  assert.deepEqual([mainAi.results[0].status, mainAi.results[0].executionMode, mainAi.llmCalls, mainAi.results[0].cacheNote], ['passed', 'ai', 1, null]);
  const mainRow = row(mainId);
  assert.deepEqual(JSON.parse(mainRow.steps_json).map((s) => s.action), ['goto', 'assert_visible']);
  const mainCached = await mainRun();
  assert.deepEqual([mainCached.results[0].status, mainCached.results[0].executionMode, mainCached.results[0].inputTokens, mainCached.llmCalls], ['passed', 'cached', 0, 0]);
  await nav(/최근 실행 리포트/).click();
  await lane.getByText('캐시 0토큰', { exact: true }).waitFor();
  await lane.getByText('2스텝 · LLM 0회').waitFor();
  await page.getByText(/조작 없이 첫 화면만 확인했습니다\./).waitFor();
  assert.equal(await page.getByText('캐시 미저장:').count(), 0);
  await openSite();
  await mainBadge('캐시 0토큰').click();
  await page.getByText('조작 없이 첫 화면만 확인합니다.').waitFor();
  await page.getByText(/heading "상품"/).waitFor();
  await page.getByText('실행이 끝났습니다.').waitFor({ state: 'detached' });
  await shot('6f-cache-first-screen');
  look.title = '점검 중';
  const mainGone = await mainRun();
  assert.deepEqual([mainGone.results[0].status, mainGone.results[0].executionMode, mainGone.llmCalls], ['failed', 'cached', 0]);
  assert.match(mainGone.results[0].summary, /^2번 스텝.*heading "상품"/);
  assert.deepEqual(row(mainId), mainRow);
  look.title = '상품';
  await qa((id) => window.qa.deleteCase({ caseId: id }), mainId);
  ok('첫 화면 케이스: AI 1회로 캐시 생성 → LLM 0회 통과, 제목이 사라지면 2번 스텝 실패');

  // 11. 실행 도중 수정
  await qa(() => window.qa.clearCache({ caseId: 1 }));
  const raced = await finished(async () => {
    await qa(async () => {
      await window.qa.startRun({ siteId: 1, envId: 1, caseIds: [1], viewports: ['pc'], headed: false });
      await window.qa.updateCase({ caseId: 1, title: '실행 중에 바꾼 상품 문구', steps: '', expected: '', path: '/products' });
    });
  });
  assert.equal(raced.results[0].status, 'passed');
  assert.match(raced.results[0].cacheNote, /실행하는 동안 케이스가 수정/);
  assert.equal(row(), undefined);
  ok('실행 도중 수정한 케이스에는 옛 내용의 캐시를 저장하지 않음');

  // 12. 손상, 모르는 버전, 초기화, 삭제
  const again = await finished(() => qa(() => window.qa.startRun({ siteId: 1, envId: 1, caseIds: [1], viewports: ['pc'], headed: false })));
  assert.equal(again.results[0].status, 'passed');
  const ready = () => qa(async () => (await window.qa.getSite({ siteId: 1 })).suites[0].cases[0].caches[0].ready);
  assert.equal(await ready(), true);
  for (const sql of ["steps_json = '{깨짐'", "steps_json = '[]'", 'format_version = 99']) {
    const saved = row();
    db((d) => d.exec(`UPDATE cached_steps SET ${sql}`));
    assert.equal(await ready(), false, sql);
    db((d) => d.prepare('UPDATE cached_steps SET steps_json = ?, format_version = ?').run(saved.steps_json, saved.format_version));
  }
  assert.equal(await ready(), true);
  await openSite();
  await page.getByRole('button', { name: '캐시 초기화' }).or(badge('TC-01', '캐시 0토큰')).first().waitFor();
  if (!(await page.getByRole('button', { name: '캐시 초기화' }).count())) await badge('TC-01', '캐시 0토큰').click();
  await page.getByRole('button', { name: '캐시 초기화' }).click();
  await badge('TC-01', '캐시 없음').waitFor();
  assert.equal(row(), undefined);
  await finished(() => qa(() => window.qa.startRun({ siteId: 1, envId: 1, caseIds: [1], viewports: ['pc'], headed: false })));
  assert.ok(row());
  await qa(() => window.qa.deleteCase({ caseId: 1 }));
  assert.equal(row(), undefined, '케이스를 지우면 캐시도 지워야 한다');
  ok('손상된 JSON·모르는 버전은 캐시 없음, 초기화, 케이스 삭제 시 함께 삭제');
  assert.deepEqual(problems, [], 'renderer 오류가 없어야 한다');
  console.log('스텝 캐시 E2E 통과');
} catch (e) {
  await dumpRun(app);
  throw e;
} finally {
  await app?.close().catch(() => {});
  await Promise.all([local.close(), prod.close(), llm.close()]);
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
