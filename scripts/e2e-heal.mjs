// 자가복구를 실제 Electron 앱으로 확인한다. 서로 영향이 없는 세 흐름을 각자의 앱·사이트·모의 LLM·임시 데이터 폴더로 동시에 실행한다.
//   검토: v2 DB 이전 → 복구 통과(캐시 불변) → 대시보드 바로가기 → 거절 → 다시 실행해 수락 → 0토큰 → 끄면 바로 실패 → 재시작 뒤 유지
//   기록: 저장 도중 실패하면 되돌림, 실행 중 버튼 비활성, 복구 도중 취소, 복구하지 못한 시도의 표시
//   보호: 오래된·손상된 제안, 옛 리포트, 복구 뒤 실패, 실행 중 수정, 문구 수정·초기화·강제 AI·삭제 때 정리
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { _electron } from 'playwright';
import { listen } from '../fixtures/listen.mjs';
import { startMockLlm } from '../fixtures/mock-llm.mjs';
import { specHash } from '../packages/core/dist/index.js';
import { dumpRun } from './dump-run.mjs';
import { hiddenUserShot } from './hide-user.mjs';

const root = join(import.meta.dirname, '..');
const desktop = join(root, 'packages/desktop');
const shots = join(root, '.artifacts/screenshots');
const executablePath = createRequire(join(desktop, 'package.json'))('electron');
const KEY = 'test-only-key-0123456789';
const CASE = { title: '상품 목록에서 상세로 이동', steps: '', expected: '', path: '/products' };
const STEPS = [
  { action: 'goto', intent: '시작 페이지 진입', relativePath: '/products' },
  { action: 'click', intent: '첫 상품 링크 클릭', locator: { by: 'role', value: 'link', name: '상품 1' } },
  { action: 'assert_text_visible', intent: "'상품 상세' 문구 표시 확인", value: '상품 상세' },
];
const withLink = (name) => STEPS.map((s) => (s.locator ? { ...s, locator: { ...s.locator, name } } : s));

async function scenario(label, body) {
  const ok = (msg) => console.log(`  ✓ [${label}] ${msg}`);
  const dataDir = mkdtempSync(join(tmpdir(), 'qa-pilot-e2e-heal-'));
  const look = { link: '상품 1', heading: '상품 상세', button: false };
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    const detail = req.url.startsWith('/product/');
    res.end(`<!doctype html><html lang="ko"><title>쇼핑몰</title><style>body{font:16px "Malgun Gothic";margin:40px}</style><h1>${detail ? look.heading : '상품'}</h1>${detail ? '<p>따뜻한 머그컵 · 12,000원</p>' : `<p>${look.button ? `<button>${look.link}</button>` : `<a href="/product/1">${look.link}</a>`}</p><p><a href="/product/2">상품 2</a></p>`}</html>`);
  });
  const url = `http://127.0.0.1:${await listen(server)}/`;
  const llm = await startMockLlm();
  const db = (f) => { const d = new DatabaseSync(join(dataDir, 'qa-pilot.sqlite')); try { return f(d); } finally { d.close(); } };
  const cached = () => db((d) => d.prepare('SELECT * FROM cached_steps').get());
  const pending = () => db((d) => d.prepare('SELECT * FROM pending_heals').get());

  // v0.2 A-1이 남긴 데이터. 설정에는 자가복구 항목이 없다.
  db((d) => {
    for (const f of ['v0.1-schema.sql', 'v0.2-a1-schema.sql']) d.exec(readFileSync(join(root, 'fixtures', f), 'utf8'));
    d.exec(`INSERT INTO sites (id, name, last_env_id, created_at) VALUES (1, '쇼핑몰', 1, 1);
      INSERT INTO test_suites (id, site_id, name, sort) VALUES (1, 1, '탐색', 1);
      INSERT INTO test_cases (id, suite_id, code, title, path, enabled, sort) VALUES (1, 1, 'TC-01', '${CASE.title}', '${CASE.path}', 1, 1);
      INSERT INTO test_runs VALUES (1, 1, 'local', 'http://127.0.0.1/', 0, 'old-model', 'done', 1000, 2000);
      INSERT INTO run_results (id, run_id, case_id, case_code, case_title, viewport, status, summary, started_at, execution_mode) VALUES (1, 1, 1, 'TC-01', '${CASE.title}', 'pc', 'passed', '예전 요약', 1000, 'cached');
      INSERT INTO app_settings VALUES ('theme', 'github-light'), ('settings', '{"headed":false}')`);
    d.prepare("INSERT INTO site_environments (id, site_id, kind, base_url, host) VALUES (1, 1, 'staging', ?, ?)").run(url, new URL(url).host);
    d.prepare("INSERT INTO cached_steps VALUES (1, 'pc', 1, ?, ?, 1000)").run(specHash(CASE), JSON.stringify(STEPS));
  });

  const x = { ok, look, llm, db, cached, pending, app: null, page: null };
  const problems = [];
  x.open = async () => {
    x.app = await _electron.launch({ executablePath, args: ['-r', join(import.meta.dirname, 'os-theme-hook.cjs'), desktop], env: { ...process.env, QA_E2E_OS: 'light', QA_PILOT_DATA_DIR: dataDir } });
    x.page = await x.app.firstWindow();
    x.page.setDefaultTimeout(20_000);
    x.page.on('pageerror', (e) => problems.push(e.message));
    x.page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
    await x.page.getByText('등록된 1개 사이트의 최근 자동 검증 현황').waitFor();
  };
  x.qa = (f, arg) => x.page.evaluate(f, arg);
  x.nav = (name) => x.page.getByRole('navigation').getByRole('button', { name }).click();
  /** 리포트의 실행 방식 태그와 스텝·호출 수 */
  x.mode = async (tag, steps) => { const lane = x.page.getByRole('group', { name: '실행 정보' }); await lane.getByText(tag, { exact: true }).waitFor(); await lane.getByText(`${steps}스텝 · LLM 1회`).waitFor(); };
  x.shot = async (name) => {
    await x.page.getByRole('alert').waitFor({ state: 'detached' });
    await x.page.mouse.move(640, 5);
    await hiddenUserShot(x.page, join(shots, `${name}.png`));
  };
  x.connect = () => x.qa(async ([base, key]) => {
    const { settings } = await window.qa.getState();
    await window.qa.saveSettings({ ...settings, provider: 'openai', openaiBaseUrl: base });
    await window.qa.setApiKey({ provider: 'openai', key });
  }, [llm.url, KEY]);
  /** 케이스를 실행하고 끝난 결과와 LLM 호출 수를 돌려준다. */
  x.run = async ({ forceAi = false, during, counted = true } = {}) => {
    const before = llm.requests.length;
    const { runId } = await x.qa((f) => window.qa.startRun({ siteId: 1, envId: 1, caseIds: [1], viewports: ['pc'], headed: false, forceAi: f }), forceAi);
    await during?.();
    for (const end = Date.now() + 60_000; ; await x.page.waitForTimeout(100)) {
      if (await x.qa(async (id) => (await window.qa.getRun({ runId: id })).status !== 'running' && !(await window.qa.getState()).run, runId)) break;
      assert.ok(Date.now() < end, '실행이 끝나지 않았다');
    }
    const r = await x.qa(async (id) => { const run = await window.qa.getRun({ runId: id }); return { ...(await window.qa.getResult({ resultId: run.results[0].id })), model: run.model }; }, runId);
    if (counted) assert.equal(r.llmCalls, llm.requests.length - before, '기록한 호출 수가 실제 요청 수와 같아야 한다');
    return r;
  };
  /** 실행을 시작해 AI가 요소를 찾는 동안 during을 실행하고, 끝난 결과를 돌려준다. 모의 LLM은 during이 끝난 뒤에 답한다. */
  x.whileHealing = async (during) => {
    let release;
    llm.control.hold = new Promise((r) => { release = r; });
    try {
      return await x.run({ during: async () => {
        for (const end = Date.now() + 30_000; !(await x.qa(async () => (await window.qa.getState()).run?.healing)); await x.page.waitForTimeout(50)) assert.ok(Date.now() < end, '자가복구를 시작하지 않았다');
        try { await during(); } finally { release(); }
      } });
    } finally { release(); llm.control.hold = null; }
  };
  x.healed = async (extra) => {
    const r = await x.run(extra);
    assert.deepEqual([r.status, r.executionMode, r.llmCalls], ['passed', 'self-healed', 1]);
    return r;
  };
  x.call = (method, extra = {}) => x.qa(([m, e]) => window.qa[m]({ caseId: 1, viewport: 'pc', ...e }).then(() => null, (e2) => e2.message), [method, extra]);
  try {
    await x.open();
    await body(x);
    assert.deepEqual(problems, [], 'renderer 오류가 없어야 한다');
  } catch (e) {
    await dumpRun(x.app, `[${label}] `);
    throw e;
  } finally {
    await x.app?.close().catch(() => {});
    await Promise.all([new Promise((r) => { server.closeAllConnections(); server.close(r); }), llm.close()]);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}

const review = scenario('검토', async (x) => {
  const { ok, look, cached, pending, db, run, healed } = x;
  // 1. v2 DB
  const original = cached();
  assert.equal(db((d) => d.prepare('PRAGMA user_version').get().user_version), 4);
  assert.deepEqual(JSON.parse(original.steps_json), STEPS);
  const old = await x.qa(() => window.qa.getResult({ resultId: 1 }));
  assert.deepEqual([old.summary, old.executionMode, old.heals, old.healPending], ['예전 요약', 'cached', [], false]);
  const state = await x.qa(() => window.qa.getState());
  assert.deepEqual([state.settings.selfHealingEnabled, state.pendingHeals], [true, []]);
  await x.connect();
  const plain = await run();
  assert.deepEqual([plain.status, plain.executionMode, plain.llmCalls, plain.model], ['passed', 'cached', 0, '캐시 (AI 호출 없음)']);
  ok('v2 DB: 캐시·결과 유지, 자가복구 기본 켜짐, 복구가 필요 없으면 LLM 0회');

  // 2. 복구와 검토
  look.link = '머그컵';
  const first = await healed();
  assert.deepEqual(cached(), original, '수락하기 전에는 확정 캐시가 그대로여야 한다');
  assert.deepEqual(JSON.parse(pending().steps_json), withLink('머그컵'));
  assert.equal(pending().result_id, first.id);
  assert.deepEqual([first.heals.length, first.heals[0].stepIndex, first.heals[0].beforeText, first.heals[0].afterText, first.healPending, first.model], [1, 2, 'link "상품 1"', 'link "머그컵"', true, 'gpt-6.2-sol']);
  assert.ok(first.inputTokens > 0);
  await x.page.getByText('검토할 복구 제안이 1건 있습니다.').waitFor();
  await x.nav(/통합 대시보드/);
  await x.page.getByRole('region', { name: '자가복구 검토 대기' }).getByText('link "상품 1" → link "머그컵"').waitFor();
  await x.shot('7-heal-dashboard');
  await x.page.getByRole('button', { name: 'TC-01 복구 제안 검토' }).click();
  await x.mode('자가복구', 3);
  const box = x.page.getByRole('region', { name: '복구 제안' });
  for (const t of ['link "상품 1"', 'link "머그컵"', '이름만 바뀐 같은 link입니다.', /Staging 환경의 실행에서 나온 제안.*다른 환경에도 적용/]) await box.getByText(t).waitFor();
  await box.locator('img').evaluate((i) => i.decode());
  await x.page.getByText('Step 2 스크린샷').waitFor();
  await x.shot('7b-heal-report');
  ok('이름이 바뀐 링크: LLM 1회로 통과, 확정 캐시 불변, 대시보드 바로가기 → 리포트에 전·후, 이유, 화면');

  // 3. 거절
  await box.getByRole('button', { name: '거절 · 기존 유지' }).click();
  await box.getByRole('button', { name: '변경 수락' }).waitFor({ state: 'detached' });
  assert.equal(pending(), undefined);
  assert.deepEqual(cached(), original);
  assert.match(await x.call('acceptHeal'), /검토할 복구 제안이 없습니다/);
  assert.deepEqual(cached(), original);
  ok('거절: 제안만 지우고 캐시 유지, 뒤늦은 수락은 거부');

  // 4. 다시 실행해 수락 (연속 클릭)
  await healed();
  await x.nav(/쇼핑몰/);
  await x.page.getByRole('button', { name: 'TC-01 복구 검토 필요' }).click();
  const panel = x.page.getByRole('region', { name: 'TC-01 캐시' });
  await panel.getByText('link "머그컵"').waitFor();
  await panel.locator('img').evaluate((i) => i.decode());
  await x.shot('7c-heal-workspace');
  if (process.env.QA_PILOT_SHOT_DIR) for (const theme of ['catppuccin-latte', 'warm-sand', 'github-dark', 'monokai', 'crimson-graphite', 'github-light']) {
    await x.page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
    await x.page.waitForTimeout(300);
    await hiddenUserShot(x.page, join(process.env.QA_PILOT_SHOT_DIR, `heal-${theme}.png`));
  }
  await panel.getByRole('button', { name: '변경 수락' }).dblclick();
  await x.page.getByText('변경을 캐시에 반영했습니다.').waitFor();
  await x.page.getByRole('button', { name: 'TC-01 복구 검토 필요' }).waitFor({ state: 'detached' });
  const accepted = cached();
  assert.deepEqual(JSON.parse(accepted.steps_json), withLink('머그컵'));
  assert.equal(accepted.spec_hash, original.spec_hash);
  assert.equal(pending(), undefined);
  assert.deepEqual(db((d) => ({ ...d.prepare('SELECT title, steps, expected, path FROM test_cases').get() })), CASE, '케이스 원문은 그대로여야 한다');
  const after = await run();
  assert.deepEqual([after.status, after.executionMode, after.llmCalls, after.inputTokens], ['passed', 'cached', 0, 0]);
  ok('재실행 → 수락(연속 클릭): 요소만 바뀐 캐시, 케이스 원문 유지, 다음 실행은 LLM 0회 통과');

  // 5. 끄기와 재시작
  await x.nav(/설정/);
  const toggle = () => x.page.getByRole('switch', { name: '자가복구 (Self-Healing)' });
  assert.equal(await toggle().isChecked(), true);
  await toggle().uncheck();
  await x.page.getByRole('button', { name: '저장', exact: true }).click();
  await x.page.getByText('설정을 이 PC에 저장했습니다.').waitFor();
  await x.shot('7d-heal-settings');
  look.link = '텀블러';
  const off = await run();
  assert.deepEqual([off.status, off.executionMode, off.llmCalls, off.heals], ['failed', 'cached', 0, []]);
  assert.match(off.summary, /^2번 스텝\(첫 상품 링크 클릭\)에서 실패했습니다: 요소를 찾지 못했습니다: link "머그컵"$/);
  await x.app.close();
  db((d) => d.exec('PRAGMA user_version = 2')); // 이전을 다시 적용해도 문제가 없어야 한다
  await x.open();
  assert.deepEqual([db((d) => d.prepare('PRAGMA user_version').get().user_version), cached()], [4, accepted]);
  await x.nav(/설정/);
  assert.equal(await toggle().isChecked(), false);
  ok('끄면 LLM 0회로 바로 실패, 재시작 뒤에도 꺼짐, 이전(v2→v4)을 다시 적용해도 그대로');

  // 6. 켰지만 연결이 없음
  await x.qa(async () => { const { settings } = await window.qa.getState(); await window.qa.saveSettings({ ...settings, provider: 'anthropic', selfHealingEnabled: true }); });
  const noAi = await run();
  assert.deepEqual([noAi.status, noAi.llmCalls, noAi.heals, noAi.summary], ['failed', 0, [], off.summary]);
  assert.deepEqual(cached(), accepted);
  ok('켜져 있어도 AI 연결이 없으면 LLM 0회로 바로 실패');
});

const guard = scenario('보호', async (x) => {
  const { ok, look, cached, pending, db, run, healed } = x;
  const original = cached();
  const view = () => x.qa(async () => (await window.qa.getSite({ siteId: 1 })).suites[0].cases[0].caches[0].heal);
  await x.connect();

  // 1. 오래된 제안: 화면에 띄워 둔 사이에 확정 캐시가 바뀌었다
  look.link = '머그컵';
  const first = await healed();
  await x.nav(/쇼핑몰/);
  await x.page.getByRole('button', { name: 'TC-01 복구 검토 필요' }).click();
  const accept = x.page.getByRole('button', { name: '변경 수락' });
  await accept.waitFor();
  const changed = JSON.stringify(withLink('다른 링크'));
  db((d) => d.prepare('UPDATE cached_steps SET steps_json = ?').run(changed));
  await accept.click();
  await x.page.getByText('복구 제안이 나온 뒤 저장된 캐시가 바뀌어 수락할 수 없습니다.').waitFor();
  assert.equal(cached().steps_json, changed, '거부한 수락은 캐시를 바꾸지 않아야 한다');
  await accept.waitFor({ state: 'detached' });
  db((d) => d.prepare('UPDATE cached_steps SET steps_json = ?').run(original.steps_json));
  assert.ok(await view());
  // 손상되거나 모르는 버전의 제안
  const good = pending();
  for (const [sql, why] of [["steps_json = '{깨짐'", /손상/], ["steps_json = '[]'", /손상/], ['format_version = 99', /손상/], ["spec_hash = 'x'", /케이스 내용이 바뀌어/]]) {
    db((d) => d.exec(`UPDATE pending_heals SET ${sql}`));
    assert.equal(await view(), null, sql);
    assert.deepEqual((await x.qa(() => window.qa.getState())).pendingHeals, []);
    assert.match(await x.call('acceptHeal'), why);
    assert.deepEqual(cached(), original);
    db((d) => d.prepare('UPDATE pending_heals SET steps_json = ?, format_version = ?, spec_hash = ?').run(good.steps_json, good.format_version, good.spec_hash));
  }
  ok('오래된 제안은 이유를 보이고 거부, 손상되거나 모르는 버전의 제안은 무시');

  // 2. 옛 리포트
  const second = await healed();
  assert.equal(pending().result_id, second.id, '다시 통과하면 최신 제안으로 바뀌어야 한다');
  assert.match(await x.call('acceptHeal', { resultId: first.id }), /더 최근에 실행한/);
  assert.match(await x.call('rejectHeal', { resultId: first.id }), /더 최근에 실행한/);
  const pendingOf = (id) => x.qa(async (r) => (await window.qa.getResult({ resultId: r })).healPending, id);
  assert.deepEqual([await pendingOf(first.id), await pendingOf(second.id)], [false, true]);
  assert.deepEqual(cached(), original);
  ok('최신 제안으로 교체, 옛 리포트에서는 수락·거절할 수 없음');

  // 3. 복구 뒤 실패
  const kept = pending();
  look.heading = '점검 중';
  const failed = await run();
  look.heading = '상품 상세';
  assert.deepEqual([failed.status, failed.executionMode, failed.llmCalls, failed.heals.length, failed.healPending], ['failed', 'cached', 1, 1, false]);
  assert.deepEqual([pending(), cached()], [kept, original]);
  await x.mode('캐시 + AI 복구 시도', 3);
  assert.equal(await x.page.getByRole('group', { name: '실행 정보' }).getByText(/캐시 0토큰/).count(), 0);
  assert.equal(await x.page.getByRole('button', { name: '변경 수락' }).count(), 0);
  await x.shot('7e-heal-failed');
  ok('복구 뒤 검증 실패: 이력만 남기고 기존 제안과 캐시 유지, 0토큰으로 표시하지 않음');

  // 4. 문구 수정
  const edit = (title) => x.qa((c) => window.qa.updateCase({ caseId: 1, ...c }), { ...CASE, title });
  await edit(` ${CASE.title} `);
  await x.qa(() => window.qa.setCasesEnabled({ caseIds: [1], enabled: true }));
  assert.ok(pending(), '의미가 같은 저장은 제안을 지우지 않아야 한다');
  await edit('상품 상세로 이동한다');
  assert.equal(pending(), undefined);
  await edit(CASE.title);
  assert.deepEqual(cached(), original);
  // 실행 도중 수정
  const raced = await healed({ during: () => edit('실행 중에 바꾼 상품 문구') });
  assert.match(raced.cacheNote, /복구 제안을 저장하지 않았습니다/);
  assert.equal(pending(), undefined);
  await edit(CASE.title);
  ok('문구를 고치면 제안 정리, 실행 도중 고치면 제안을 저장하지 않음');

  // 5. 강제 AI, 초기화, 삭제. 제안을 만드는 실행은 느리므로 앞에서 만든 제안을 다시 넣어 확인한다.
  const restore = () => db((d) => d.prepare(`INSERT INTO pending_heals (${Object.keys(kept).join()}) VALUES (${Object.keys(kept).map(() => '?').join()})`).run(...Object.values(kept)));
  restore();
  assert.ok(await view());
  look.link = '상품 1';
  const forced = await run({ forceAi: true });
  assert.deepEqual([forced.status, forced.executionMode], ['passed', 'ai']);
  assert.equal(pending(), undefined);
  restore();
  await x.qa(() => window.qa.clearCache({ caseId: 1 }));
  assert.deepEqual([pending(), cached()], [undefined, undefined]);
  restore();
  await x.qa(() => window.qa.deleteCase({ caseId: 1 }));
  assert.equal(pending(), undefined);
  assert.deepEqual((await x.qa(() => window.qa.getResult({ resultId: 2 }))).caseId, null);
  ok('강제 AI로 캐시 교체, 캐시 초기화, 케이스 삭제 때 제안도 정리');
});

const records = scenario('기록', async (x) => {
  const { ok, look, cached, pending, db, run, healed } = x;
  await x.connect();
  const original = cached();
  const region = (name) => x.page.getByRole('region', { name });
  const onShow = () => x.page.getByRole('button', { name: '스텝 화면 보기' });

  // 1. 결과를 저장하는 도중의 실패. 어느 쓰기가 실패해도 결과·제안·캐시·모델이 함께 되돌아가야 한다.
  look.link = '머그컵';
  const blank = (id) => db((d) => ({ ...d.prepare('SELECT summary, steps_json, heals_json FROM run_results WHERE id = ?').get(id) }));
  for (const [name, on, forceAi] of [['결과', 'UPDATE OF steps_json ON run_results', false], ['모델', 'UPDATE OF model ON test_runs', false], ['결과, AI 실행', 'UPDATE OF steps_json ON run_results', true]]) {
    if (forceAi) look.link = '상품 1'; // 모의 LLM이 통과시키는 화면. 통과한 캐시는 아래 기존 캐시와 내용이 다르다.
    db((d) => d.exec(`CREATE TRIGGER fail_write BEFORE ${on} BEGIN SELECT RAISE(ABORT, 'disk test'); END`));
    const r = await run({ forceAi, counted: false });
    db((d) => d.exec('DROP TRIGGER fail_write'));
    await x.page.getByRole('alert').getByText(/실행이 중단되었습니다: .*disk test/).waitFor();
    assert.equal(pending(), undefined, `${name} 저장이 실패하면 제안도 남지 않아야 한다`);
    assert.deepEqual(cached(), original, `${name} 저장이 실패하면 캐시도 그대로여야 한다`);
    assert.deepEqual([r.steps, r.heals, blank(r.id).summary], [[], [], ''], `${name} 저장이 실패하면 결과도 남지 않아야 한다`);
  }
  ok('저장 도중 실패: 결과·제안·캐시·모델을 모두 되돌림');

  // 2. 실행 중에는 검토할 수 없다
  look.link = '머그컵';
  const first = await healed();
  const kept = pending();
  const buttons = () => ['거절 · 기존 유지', '변경 수락'].map((name) => x.page.getByRole('button', { name }));
  const states = () => Promise.all(buttons().map((b) => b.isEnabled()));
  await x.nav(/최근 실행 리포트/);
  await region('복구 제안').waitFor();
  assert.deepEqual(await states(), [true, true]);
  // 3. 같은 실행을 복구 도중에 취소한다
  const cancelled = await x.whileHealing(async () => {
    await x.page.getByRole('button', { name: '■ 중지' }).waitFor();
    assert.deepEqual(await states(), [false, false], '리포트');
    await x.nav(/쇼핑몰/);
    await x.page.getByRole('button', { name: 'TC-01 복구 검토 필요' }).click();
    await buttons()[1].waitFor();
    assert.deepEqual(await states(), [false, false], '워크스페이스');
    await x.qa(() => window.qa.cancelRun());
  });
  await x.page.getByRole('button', { name: '■ 중지' }).waitFor({ state: 'detached' });
  assert.deepEqual(await states(), [true, true], '끝나면 다시 누를 수 있어야 한다');
  assert.deepEqual(pending(), kept);
  ok('실행 중에는 리포트와 워크스페이스에서 수락·거절을 누를 수 없음');

  assert.deepEqual([cancelled.status, cancelled.steps.map((s) => s.index), cancelled.heals.map((h) => [h.stepIndex, h.afterText])], ['cancelled', [1], [[2, undefined]]]);
  await x.nav(/최근 실행 리포트/);
  await x.page.getByText('취소됨', { exact: true }).first().waitFor();
  await region('자가복구 시도 1스텝').getByText('자가복구 시도 1스텝', { exact: true }).waitFor();
  await x.page.getByText('Step 1 스크린샷').waitFor();
  assert.equal(await onShow().count(), 0, '기록에 없는 스텝으로 가는 버튼은 없어야 한다');
  ok('복구 도중 취소: 기록에 없는 스텝 대신 마지막 스텝을 보여 주고 화면 보기 버튼을 숨김');

  // 4. 복구하지 못한 시도와, 복구한 스텝의 표시
  look.button = true;
  const missed = await run();
  look.button = false;
  assert.deepEqual([missed.status, missed.llmCalls, missed.heals.map((h) => [h.stepIndex, h.afterText])], ['failed', 1, [[2, undefined]]]);
  await x.mode('캐시 + AI 복구 시도', 2);
  await region('자가복구 시도 1스텝').waitFor();
  assert.equal(await region('복구 제안').count(), 0);
  await x.page.getByText('Step 2 스크린샷').waitFor();
  await x.shot('7f-heal-attempt');
  await x.page.getByRole('list', { name: '스텝 타임라인' }).getByRole('button', { name: /^✅?\s*1\./ }).click();
  await x.page.getByText('Step 1 스크린샷').waitFor();
  await onShow().click();
  await x.page.getByText('Step 2 스크린샷').waitFor();
  await x.page.getByRole('button', { name: /1\/1 통과/ }).first().click();
  await region('복구 제안').getByText('자가복구 1스텝', { exact: true }).waitFor();
  assert.equal((await x.qa(async (id) => (await window.qa.getResult({ resultId: id })).healPending, first.id)), true);
  await x.page.getByText('Step 2 스크린샷').waitFor();
  ok('복구하지 못한 시도는 "자가복구 시도"로 구분, 기록에 있는 스텝은 화면 보기로 이동');
});

const done = await Promise.allSettled([review, guard, records]);
for (const d of done) if (d.status === 'rejected') { console.error(d.reason); process.exitCode = 1; }
if (!process.exitCode) console.log('자가복구 E2E 통과');
