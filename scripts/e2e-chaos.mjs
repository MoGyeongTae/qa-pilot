// 엣지케이스 공격을 실제 Electron 앱으로 확인한다: 운영 환경 차단 → 키보드로 여닫기 → 더블클릭, API 오류, API 지연을 결함이 있는 화면과 막은 화면에 각각 실행 → 리포트 → 집계·캐시·복구 제안이 그대로인지 → 캐시 없는 케이스.
// 모의 LLM과 이 파일의 작은 사이트에만 요청을 보내고, 임시 데이터 폴더를 지우고 끝난다.
import assert from 'node:assert/strict';
import { startMockLlm } from '../fixtures/mock-llm.mjs';
import { specHash } from '../packages/core/dist/index.js';
import { e2e, KEY } from './e2e-helpers.mjs';

const TOKEN = 'zx81-secret-token-value';
const page = (title, body) => `<!doctype html><html lang="ko"><title>${title}</title><style>body{font:16px "Malgun Gothic";margin:40px}</style><div id="root">${body}</div></html>`;
/** 저장 화면. guard는 누르자마자 버튼을 막는 코드다. */
const save = (name, guard) => page('저장', `<h1>주문서</h1><button id="b">저장</button><p id="out"></p><script>b.onclick = async () => { ${guard}; await fetch('/api/${name}?token=${TOKEN}', { method: 'POST', body: JSON.stringify({ item: '머그컵' }) }); out.textContent = '저장했습니다'; };</script>`);
/** 목록 화면. 나쁜 화면은 응답이 늦으면 없는 값을 읽고, 오류가 오면 화면을 비운다. */
const LIST_BAD = page('목록', `<h1>재고</h1><p id="out"></p><script>let items; setTimeout(() => items.length, 1000);
  fetch('/api/list-bad').then(async (r) => { if (!r.ok) { items = []; root.remove(); return; } items = await r.json(); out.textContent = '재고 ' + items.length + '건'; });</script>`);
const LIST_OK = page('목록', `<h1>재고</h1><p id="out" role="status">불러오는 중</p><script>
  fetch('/api/list-ok').then(async (r) => { if (!r.ok) { out.setAttribute('role', 'alert'); out.textContent = '재고를 불러오지 못했습니다. 다시 시도해 주세요.'; return; } out.textContent = '재고 ' + (await r.json()).length + '건'; });</script>`);
const PAGES = { '/save-bad': save('save-bad', ''), '/save-ok': save('save-ok', 'b.disabled = true'), '/list-bad': LIST_BAD, '/list-ok': LIST_OK };
/** seen에는 서버가 받은 API 요청을 적는다. 공격이 실제로 몇 번 닿았는지 본다. */
const shop = (seen) => (req, res) => {
  const { pathname } = new URL(req.url, 'http://a');
  if (pathname.startsWith('/api/')) {
    seen.push(`${req.method} ${pathname}`);
    req.resume();
    // 저장은 응답하기까지 시간이 걸린다. 그사이에 한 번 더 누를 수 있다.
    return void setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' }).end('["머그컵","접시"]'), req.method === 'POST' ? 400 : 0);
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(PAGES[pathname] ?? page('쇼핑몰', pathname.startsWith('/product/') ? '<h1>상품 상세</h1>' : '<h1>상품</h1><a href="/product/1">상품 1</a>'));
};
const goto = (relativePath) => ({ action: 'goto', intent: '열기', relativePath });
const see = (value) => ({ action: 'assert_text_visible', intent: `${value} 확인`, value });
const press = { action: 'click', intent: '저장 누르기', locator: { by: 'role', value: 'button', name: '저장' } };
/** [제목, 경로, 스텝]. 스텝이 없으면 AI로 실행한다. */
const CASES = [
  ['저장하면 안내가 나온다 (막지 않음)', '/save-bad', [press, see('저장했습니다')]], ['저장하면 안내가 나온다 (막음)', '/save-ok', [press, see('저장했습니다')]],
  ['재고가 보인다 (대비 없음)', '/list-bad', [see('재고 2건')]], ['재고가 보인다 (대비함)', '/list-ok', [see('재고 2건')]],
  ['상품 목록에서 상세로 이동', '/products', null],
];
const BLOCKED = '운영 환경에서는 엣지케이스 공격을 실행할 수 없습니다';

/** 앱을 띄우고 케이스와 캐시를 넣은 뒤 일반 실행까지 해 둔다. */
async function prepare(t) {
  const { db, qa, nav } = t;
  const seen = [];
  const [url, live] = await Promise.all([t.serve(shop(seen)), t.serve(shop(seen))]);
  const llm = t.use(await startMockLlm());
  const win = await t.open();
  const ids = await qa(async ([base, prod, api, key, cases]) => {
    const { settings } = await window.qa.getState();
    await window.qa.saveSettings({ ...settings, connection: 'api', provider: 'openai', openaiBaseUrl: api, headed: false, selfHealingEnabled: true, models: { ...settings.models, openai: { run: 'mock-model', draft: 'mock-draft' } } });
    await window.qa.setApiKey({ provider: 'openai', key });
    await window.qa.createSite({ name: '쇼핑몰', envs: [{ name: 'QA', url: base, production: false }, { name: '라이브', url: prod, production: true }, { name: '라이브 별칭', url: `${prod}beta/`, production: false }] });
    const siteId = (await window.qa.getState()).sites[0].id;
    for (const [title] of cases) await window.qa.addCase({ siteId, suiteId: null, title });
    const site = await window.qa.getSite({ siteId });
    const list = site.suites.flatMap((s) => s.cases);
    for (const [i, c] of list.entries()) await window.qa.updateCase({ caseId: c.id, title: c.title, steps: '', expected: '', path: cases[i][1] });
    return { siteId, envs: site.envs.map((e) => e.id), cases: list.map((c) => c.id) };
  }, [url, live, llm.url, KEY, CASES]);
  await t.close();
  db((d) => {
    for (const [i, [, path, steps]] of CASES.entries()) {
      const c = d.prepare('SELECT * FROM test_cases WHERE id = ?').get(ids.cases[i]);
      if (steps) d.prepare("INSERT INTO cached_steps (case_id, viewport, format_version, spec_hash, steps_json, updated_at) VALUES (?, 'pc', 1, ?, ?, 1)").run(c.id, specHash(c), JSON.stringify([goto(path), ...steps]));
    }
  });
  await t.open();
  const p = t.page;
  const openSite = () => nav(/쇼핑몰/);
  const attack = p.getByRole('button', { name: '⚡ 엣지케이스 공격' });
  const panel = p.getByRole('dialog', { name: '엣지케이스 공격' });
  const banner = p.getByRole('region', { name: '엣지케이스 공격 요약' });
  const card = p.getByRole('region', { name: '엣지케이스 공격 진단' });
  const env = (i) => p.getByLabel('환경', { exact: true }).selectOption(String(ids.envs[i]));
  const noToast = () => p.locator('[role="alert"].fixed').waitFor({ state: 'detached' });
  const caseIds = (...n) => n.map((i) => ids.cases[i - 1]);
  const choose = (...n) => qa(async ([all, on]) => { await window.qa.setCasesEnabled({ caseIds: all, enabled: false }); await window.qa.setCasesEnabled({ caseIds: on, enabled: true }); }, [ids.cases, caseIds(...n)]);
  const details = (runId) => qa(async (id) => Promise.all((await window.qa.getRun({ runId: id })).results.map((r) => window.qa.getResult({ resultId: r.id }))), runId);
  const latest = () => qa(async () => (await window.qa.listRuns())[0]?.id ?? 0);
  /** 누르고, 끝난 실행의 결과와 그동안 서버와 AI가 받은 요청을 돌려준다. */
  const strike = async (start) => {
    const [before, calls] = [await latest(), llm.requests.length];
    seen.length = 0;
    await start();
    const runId = await (async () => { for (;;) { const id = await latest(); if (id > before) return id; await p.waitForTimeout(50); } })();
    await t.ended(runId);
    return { runId, results: await details(runId), seen: [...seen], llmCalls: llm.requests.length - calls };
  };
  const outcome = (r) => [r.status, r.chaos.report.verdict, [...new Set(r.chaos.report.findings.map((f) => f.kind))]];

  // 기준이 될 일반 실행
  const regular = (...n) => qa(async ([i, list]) => window.qa.startRun({ siteId: i.siteId, envId: i.envs[0], caseIds: list, viewports: ['pc'], headed: false }), [ids, caseIds(...n)]);
  const base = await strike(() => regular(1, 2, 3, 4));
  assert.deepEqual(base.results.map((r) => [r.status, r.executionMode, r.chaos]), Array(4).fill(['passed', 'cached', null]), '공격하지 않으면 모두 통과하는 화면이어야 한다');
  /** 공격으로 달라지면 안 되는 것: 대시보드, 워크스페이스, 캐시, 복구 제안 */
  const untouched = async () => [await qa(async (siteId) => { const { overview, sites, failures, pendingHeals } = await window.qa.getState(); return JSON.stringify([overview, sites, failures, pendingHeals, { ...(await window.qa.getSite({ siteId })), suites: (await window.qa.getSite({ siteId })).suites.map((s) => s.cases.map((c) => ({ ...c, enabled: null }))) }]); }, ids.siteId), db((d) => JSON.stringify(['cached_steps', 'pending_heals'].map((n) => d.prepare(`SELECT * FROM ${n}`).all())))];
  const radio = (name) => panel.getByRole('radio', { name });
  /** 팝오버에서 골라 시작한다. */
  const launch = (...names) => strike(async () => {
    await noToast();
    await openSite();
    await attack.click();
    for (const name of [...names, /^선택한 케이스/]) await radio(name).check();
    await panel.getByRole('button', { name: '⚡ 공격 시작' }).click();
  });
  return { p, ids, base, openSite, attack, panel, banner, card, env, noToast, choose, latest, strike, regular, outcome, untouched, radio, launch };
}

/** 운영 환경, 팝오버, 더블클릭, 대상이 없는 케이스, 실행 뒤의 흔적 */
const first = e2e({ name: 'chaos', label: '더블클릭' }, async (t) => {
  const { ok, db, qa } = t;
  const { p, ids, base, openSite, attack, panel, banner, card, env, noToast, choose, latest, strike, regular, outcome, untouched, radio, launch } = await prepare(t);
  await choose(1, 2);
  const before = await untouched();

  // 1. 운영 환경
  await openSite();
  for (const [i, text] of [[1, `⚡ ${BLOCKED}.`], [2, `⚡ ${BLOCKED} (이 사이트의 다른 환경이 같은 호스트와 포트를 운영으로 등록했습니다).`]]) {
    await env(i);
    await p.getByText(text, { exact: true }).waitFor();
    assert.equal(await attack.getAttribute('aria-disabled'), 'true');
    assert.equal(await attack.evaluate((e) => document.getElementById(e.getAttribute('aria-describedby')).textContent), text);
    await attack.click({ force: true });
    await attack.focus();
    assert.ok(await attack.evaluate((e) => e === document.activeElement), '키보드로 이유를 알 수 있게 포커스를 받아야 한다');
    await p.keyboard.press('Enter');
    assert.equal(await panel.count(), 0);
  }
  await p.waitForTimeout(200);
  await t.themes('chaos-blocked');
  for (const envId of ids.envs.slice(1)) {
    const error = await qa(async ([i, e]) => window.qa.startChaos({ siteId: i.siteId, envId: e, caseIds: i.cases, viewports: ['pc'], headed: false, chaos: { mode: 'double_click' } }).then(() => null, (x) => x.message), [ids, envId]);
    assert.match(error ?? '', new RegExp(BLOCKED));
  }
  assert.equal(await latest(), base.runId, '막힌 공격은 실행 기록을 남기지 않아야 한다');
  ok('운영 환경과 같은 호스트를 쓰는 환경: 버튼이 막히고 이유가 보이며, IPC로 직접 불러도 거부');

  // 2. 키보드로 열고, 고르고, 닫는다
  await env(0);
  await attack.focus();
  await p.keyboard.press('Enter');
  await panel.waitFor();
  assert.ok(await radio('더블클릭 중복 요청').evaluate((e) => e === document.activeElement));
  await panel.getByText('케이스 2개 · AI 사용 없음(0토큰)').waitFor();
  await panel.getByText('공격은 QA 환경에 실제 요청을 보냅니다.').waitFor();
  await panel.getByText('확정 캐시 · 자가복구 · 일반 회귀 기준에는 영향을 주지 않습니다.').waitFor();
  await p.keyboard.press('ArrowDown');
  assert.ok(await radio('API 지연').isChecked() && await radio('3초').isChecked());
  await p.keyboard.press('ArrowDown');
  assert.ok(await radio('500 서버 오류').isChecked() && await radio('모든 API').isChecked());
  await radio(/전체 케이스/).check();
  await panel.getByText('케이스 5개 · 캐시 없는 1개는 AI 사용').waitFor();
  await t.themes('chaos-menu');
  await t.narrow('12-chaos-menu-narrow', async () => {
    const box = await panel.boundingBox();
    const size = await qa(() => [innerWidth, innerHeight]);
    assert.ok(box.x >= 0 && box.x + box.width <= size[0] && box.height <= size[1], '팝오버가 좁은 창 안에 있어야 한다');
    await panel.getByRole('button', { name: '⚡ 공격 시작' }).click({ trial: true });
  });
  await p.keyboard.press('Escape');
  await panel.waitFor({ state: 'detached' });
  assert.ok(await attack.evaluate((e) => e === document.activeElement), '닫으면 버튼으로 돌아와야 한다');
  ok('팝오버: 키보드로 열고 고르고 닫기, 케이스 수·환경·AI 사용 안내, 940×640에서도 창 안에 표시');

  // 3. 더블클릭
  await choose(1, 2, 5);
  const double = await launch('더블클릭 중복 요청');
  assert.deepEqual(double.results.map(outcome), [['failed', 'defect', ['duplicate_mutation']], ['passed', 'resilient', []], ['blocked', 'not_applied', []]], '링크만 누르는 케이스는 통과가 아니라 검증 불가여야 한다');
  assert.deepEqual([double.seen.filter((x) => x === 'POST /api/save-bad').length, double.seen.filter((x) => x === 'POST /api/save-ok').length], [2, 1]);
  assert.deepEqual(double.results.map((r) => r.chaos.report.clicks.map((c) => c.outcome)), [['clicked'], ['disabled'], ['skipped']]);
  await card.getByText('결함 발견').waitFor();
  await banner.getByText('⚡ 더블클릭 공격').waitFor();
  await banner.getByText('두 번 누름 1번 · 화면이 막음 1번').waitFor();
  await card.getByText(/POST \/api\/save-bad · 2번 전송 · 클릭 간격 \d+ms/).waitFor();
  assert.ok(!(await p.locator('main').innerText()).includes(TOKEN), '주소의 토큰이 보이지 않아야 한다');
  assert.equal(await p.getByRole('region', { name: '필터와 비교 기준' }).count(), 0);
  await t.themes('chaos-double');
  await noToast();
  await t.shot('12-chaos-double-click');
  await t.narrow('12-chaos-report-narrow');
  ok('더블클릭: 막지 않은 화면은 중복 요청 2건으로 실패, 누르자마자 막은 화면은 통과, 링크만 누르는 케이스는 검증 불가, 서버가 받은 수도 같음');

  // 4. 공격할 대상이 없는 케이스
  await choose(5);
  const none = await launch('API 오류', '429 요청이 너무 많음');
  assert.deepEqual([none.results.map(outcome), none.results[0].executionMode, none.llmCalls > 0], [[['blocked', 'not_applied', []]], 'ai', true]);
  await card.getByText(/주입 대상 API 없음 \(0건\)/).waitFor();
  await banner.getByText('⚡ HTTP 429 주입').waitFor();
  ok('API를 부르지 않는 케이스: 통과가 아니라 검증 불가로 끝내고 이유를 표시, 캐시가 없으면 AI로 실행');

  // 5. 흔적
  await choose(1, 2);
  assert.deepEqual(await untouched(), before, '공격 전후로 대시보드, 케이스 목록, 캐시, 복구 제안이 같아야 한다');
  const history = await qa(() => window.qa.listRuns());
  assert.deepEqual(history.map((r) => r.chaos?.config.mode ?? null), ['api_error', 'double_click', null]);
  const again = await strike(() => regular(1));
  const compared = await qa((id) => window.qa.getComparison({ resultId: id, baselineRunId: null }), again.results[0].id);
  assert.deepEqual([compared.baseline.runId, compared.runs.map((r) => r.runId)], [base.runId, [base.runId]]);
  const batch = await strike(() => qa(() => window.qa.startBatch()));
  assert.deepEqual([batch.results.map((r) => r.chaos), batch.seen.filter((x) => x === 'POST /api/save-bad').length], [[null, null], 1]);
  const stored = db((d) => JSON.stringify(['test_runs', 'run_results'].map((n) => d.prepare(`SELECT * FROM ${n}`).all())));
  assert.ok(!stored.includes(TOKEN) && !/sha256|bodyHash/i.test(stored), 'DB에 토큰과 본문 해시가 남지 않아야 한다');
  ok('대시보드·케이스 목록·캐시·복구 제안은 그대로, 비교 기준은 공격 이전의 일반 실행, 일괄 실행은 공격하지 않음');
});

/** API 오류와 지연 */
const second = e2e({ name: 'chaos', label: 'API' }, async (t) => {
  const { ok, qa } = t;
  const { p, banner, choose, outcome, untouched, launch } = await prepare(t);
  await choose(3, 4);
  const before = await untouched();

  // 1. API 오류
  const error = await launch('API 오류', '500 서버 오류');
  assert.deepEqual(error.results.map(outcome), [['failed', 'defect', ['blank_screen']], ['passed', 'resilient', []]]);
  assert.deepEqual(error.results.map((r) => r.chaos.report.errorNoticeDetected), [false, true]);
  assert.ok(!error.seen.includes('GET /api/list-ok'), '오류를 돌려준 요청은 서버에 닿지 않아야 한다');
  await banner.getByText('⚡ HTTP 500 주입').waitFor();
  await p.getByRole('tab', { name: /^Network 오류/ }).click();
  await p.getByRole('tabpanel').getByText('공격이 주입한 응답 · 판정 제외').first().waitFor();
  assert.equal(await p.getByRole('button', { name: /^예상 오류로 추가/ }).count(), 0);
  const refused = await qa((id) => window.qa.addExpectedError({ resultId: id, index: 0 }).then(() => null, (e) => e.message), error.results[0].id);
  assert.match(refused ?? '', /예상 오류로 등록할 수 없습니다/);
  await t.themes('chaos-error');
  ok('API 오류 500: 화면을 비우는 앱은 실패, 안내를 보인 앱은 통과, 서버에는 닿지 않고 예상 오류로 등록할 수 없음');

  // 2. API 지연
  const delay = await launch('API 지연', '1.5초');
  assert.deepEqual(delay.results.map(outcome), [['failed', 'defect', ['pageerror']], ['passed', 'resilient', []]]);
  for (const r of delay.results) assert.deepEqual(r.chaos.report.requests.map((q) => [q.injectedMs, q.durationMs >= 1500]), [[1500, true]]);
  assert.deepEqual(delay.seen.sort(), ['GET /api/list-bad', 'GET /api/list-ok']);
  await banner.getByText('⚡ API 지연 1.5s').waitFor();
  ok('API 지연 1.5초: 응답 전에 값을 읽는 앱은 예외로 실패, 기다리는 앱은 통과');
  assert.deepEqual(await untouched(), before, '공격 전후로 대시보드, 케이스 목록, 캐시, 복구 제안이 같아야 한다');
  ok('결함이 나와도 대시보드·케이스 목록·캐시·복구 제안은 그대로');
});
if ((await Promise.all([first, second])).every(Boolean)) console.log('엣지케이스 공격 E2E 통과');
