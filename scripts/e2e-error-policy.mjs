// 오류 판정 기준과 케이스별 예상 오류를 실제 Electron 앱으로 확인한다: 기본값에서 403 실패 → 리포트에서 예상 오류로 추가 → 캐시 0토큰 통과 → 필수 발생(403 통과, 200 실패) → 설정 토글 → 손상된 규칙.
// 모의 LLM과 이 파일의 작은 사이트만 쓰고, 임시 데이터 폴더를 지우고 끝난다.
import assert from 'node:assert/strict';
import { startMockLlm } from '../fixtures/mock-llm.mjs';
import { e2e, KEY } from './e2e-helpers.mjs';

// 상세 화면이 관리자 API를 부르는 상품 사이트. 화면에 보이는 글자는 API의 응답과 관계없이 같으므로, 판정이 달라지면 오류 기준 때문이다.
const site = { status: 200, log: false, cors: '' };
const shop = (req, res) => {
  if (req.url.startsWith('/api/admin')) return void res.writeHead(site.status, { 'content-type': 'application/json' }).end('{}');
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  const detail = req.url.startsWith('/product/');
  res.end(`<!doctype html><html lang="ko"><title>쇼핑몰</title><style>body{font:16px "Malgun Gothic";margin:40px}</style><h1>${detail ? '상품 상세' : '상품'}</h1>${detail ? `<script>fetch('/api/admin?token=${KEY}');${site.cors && `fetch('${site.cors}').catch(() => {});`}${site.log ? "console.error('재고를 불러오지 못했습니다');" : ''}</script>` : '<p><a href="/product/1">상품 1</a></p>'}</html>`);
};

await e2e({ name: 'error-policy', done: '오류 판정 E2E 통과' }, async (t) => {
  const { ok, db, qa, nav, shot } = t;
  const url = await t.serve(shop);
  const llm = t.use(await startMockLlm());
  const page = await t.open();
  const policy = { hard: page.getByLabel('5xx · 미처리 예외 발생 시 실패'), client: page.getByLabel(/1st-party 4xx/), log: page.getByLabel('console.error 발생 시 실패') };
  const noToast = () => page.getByRole('alert').waitFor({ state: 'detached' });
  const saveSettings = async () => { await noToast(); await page.getByRole('button', { name: '저장', exact: true }).click(); await page.getByText('설정을 이 PC에 저장했습니다.').waitFor(); };

  // 1. 설정: 기본값, 숨은 키
  await nav('설정');
  assert.deepEqual(await Promise.all(Object.values(policy).map((c) => c.isChecked())), [true, true, false]);
  await page.getByLabel(/API Key/).last().fill(KEY);
  await page.getByText('로컬 CLI', { exact: true }).click();
  await saveSettings();
  assert.deepEqual(Object.values(await qa(async () => (await window.qa.getState()).hasKey)).filter(Boolean), [], 'CLI로 바꾸기 전에 적은 키를 저장하면 안 된다');
  await page.getByText('API Key (BYOK)', { exact: true }).click();
  assert.equal(await page.getByLabel(/API Key/).last().inputValue(), '');
  ok('설정 기본값(5xx·예외 켬, 4xx 켬, console.error 끔), API → CLI로 바꾸면 적어 둔 키를 저장하지 않음');

  await qa(async ([base, api, key]) => {
    const { settings } = await window.qa.getState();
    await window.qa.saveSettings({ ...settings, connection: 'api', provider: 'openai', openaiBaseUrl: api, headed: false, models: { ...settings.models, openai: { run: 'mock-model', draft: 'mock-draft' } } });
    await window.qa.setApiKey({ provider: 'openai', key });
    await window.qa.createSite({ name: '쇼핑몰', envs: [{ name: 'Local', url: base, production: false }] });
    const [{ id }] = (await window.qa.getState()).sites;
    await window.qa.addCase({ siteId: id, suiteId: null, title: '상품 목록에서 상세로 이동' });
  }, [url, llm.url, KEY]);
  const ids = await qa(async () => { const s = await window.qa.getSite({ siteId: (await window.qa.getState()).sites[0].id }); return { siteId: s.id, envId: s.envs[0].id, caseId: s.suites[0].cases[0].id }; });
  const rules = () => qa(async (i) => (await window.qa.getSite({ siteId: i.siteId })).suites[0].cases[0].expectedErrors, ids);
  /** 케이스를 실행하고 결과를 돌려준다. */
  const run = async () => {
    const before = llm.requests.length;
    const { runId } = await qa((i) => window.qa.startRun({ siteId: i.siteId, envId: i.envId, caseIds: [i.caseId], viewports: ['pc'], headed: false }), ids);
    await t.ended(runId);
    const r = await qa(async (id) => window.qa.getResult({ resultId: (await window.qa.getRun({ runId: id })).results[0].id }), runId);
    return { ...r, got: [r.status, r.executionMode, llm.requests.length - before] };
  };
  const report = async () => { await nav(/최근 실행 리포트/); await page.getByRole('heading', { name: /^TC-01 ·/ }).waitFor(); };
  const why = page.getByRole('region', { name: '실패 사유' });
  const dialog = page.getByRole('dialog');
  const edit = async () => { await nav(/쇼핑몰/); await page.getByRole('button', { name: 'TC-01 편집' }).click(); await dialog.waitFor(); };
  const saveCase = async () => { await dialog.getByRole('button', { name: '저장' }).click(); await dialog.waitFor({ state: 'detached' }); };

  // 2. 기본값에서 403이면 실패, 리포트에서 등록하면 캐시로 통과
  assert.deepEqual((await run()).got, ['passed', 'ai', 2]);
  site.status = 403;
  const denied = await run();
  assert.deepEqual(denied.got, ['failed', 'cached', 0]);
  await report();
  await why.getByText('예상하지 않은 오류 1건이 나서 실패로 처리했습니다.').waitFor();
  await page.getByRole('tab', { name: /^Network 오류/ }).click();
  await noToast();
  await page.getByRole('tabpanel').scrollIntoViewIfNeeded();
  await shot('9-error-policy-failed');
  await t.themes('error-failed');
  await page.getByRole('button', { name: /^예상 오류로 추가: / }).first().click();
  await page.getByText('✓ 예상 오류로 등록됨').first().waitFor();
  assert.deepEqual(await rules(), [{ kind: 'http', status: 403, pattern: '/api/admin' }], '주소의 쿼리는 규칙에 넣지 않아야 한다');
  await why.waitFor(); // 지난 결과의 판정은 그대로다
  assert.ok(!db((d) => JSON.stringify([d.prepare('SELECT * FROM test_cases').all(), d.prepare('SELECT * FROM run_results').all()])).includes(KEY), 'DB에 토큰이 남지 않아야 한다');
  const allowed = await run();
  assert.deepEqual([allowed.got, allowed.inputTokens], [['passed', 'cached', 0], 0]);
  await report();
  await page.getByRole('tab', { name: /^Network 오류/ }).click();
  await page.getByRole('tabpanel').getByText('예상 오류', { exact: true }).first().waitFor();
  ok('403: 기본값에서 실패 → 리포트에서 예상 오류로 추가 → 기존 캐시로 0토큰 통과');

  // 3. 키보드로 필수 발생으로 바꾼다
  await edit();
  const first = dialog.getByRole('group', { name: '예상 오류 1' });
  await first.getByLabel('판정').focus();
  await page.keyboard.press('End');
  assert.equal(await first.getByLabel('판정').inputValue(), 'required');
  await dialog.getByRole('button', { name: '+ 예상 오류 추가' }).focus();
  await page.keyboard.press('Enter');
  const second = dialog.getByRole('group', { name: '예상 오류 2' });
  assert.ok(await second.getByLabel('종류').evaluate((e) => e === document.activeElement), '추가한 규칙으로 초점이 가야 한다');
  await second.getByLabel('상태 코드').selectOption('custom');
  await second.getByLabel(/^코드/).fill('200');
  await dialog.getByRole('button', { name: '저장' }).click();
  assert.ok(await dialog.isVisible(), '범위 밖 상태 코드는 저장되지 않아야 한다');
  await second.getByLabel(/^코드/).fill('418');
  await second.getByLabel(/^경로/).fill('/api/teapot');
  await shot('9b-error-policy-editor');
  await t.themes('error-editor');
  // 상태 코드가 없는 종류는 두 칸을 꽉 채운다
  const kinds = async (size) => {
    for (const kind of ['http', 'console', 'pageerror']) {
      await second.getByLabel('종류').selectOption(kind);
      const gap = await second.evaluate((g) => g.firstElementChild.getBoundingClientRect().right - g.firstElementChild.lastElementChild.getBoundingClientRect().right);
      assert.ok(Math.abs(gap) < 1, `${size} ${kind}: 오른쪽에 빈 칸이 없어야 한다 (${gap}px)`);
      await second.scrollIntoViewIfNeeded();
      await shot(`9i-error-policy-editor-${size}-${kind}`);
    }
    await second.getByLabel('종류').selectOption('http');
  };
  await kinds('wide');
  await t.narrow('9c-error-policy-editor-narrow', async () => {
    await kinds('narrow');
    const over = await dialog.evaluate((d) => [d, ...d.querySelectorAll('*')].filter((e) => !e.matches('input, select, textarea, option') && e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline').map((e) => `${e.tagName} ${e.textContent.slice(0, 40)}`));
    assert.deepEqual(over, [], '좁은 창에서 편집기가 가로로 넘치지 않아야 한다');
    await dialog.getByRole('button', { name: '저장' }).scrollIntoViewIfNeeded();
  });
  await second.getByRole('button', { name: '예상 오류 2 삭제' }).focus();
  await page.keyboard.press('Enter');
  assert.ok(await dialog.getByRole('button', { name: '+ 예상 오류 추가' }).evaluate((e) => e === document.activeElement), '삭제한 뒤 초점이 사라지지 않아야 한다');
  await saveCase();
  await page.getByText('예상 오류 1', { exact: true }).waitFor();
  assert.deepEqual(await rules(), [{ kind: 'http', status: 403, pattern: '/api/admin', required: true }]);
  assert.deepEqual((await run()).got, ['passed', 'cached', 0]);
  await report();
  await page.getByRole('tab', { name: /^Network 오류/ }).click();
  await page.getByText('✓ 필수 충족').first().waitFor();
  await noToast();
  await page.getByRole('tabpanel').scrollIntoViewIfNeeded();
  await shot('9d-error-policy-required');
  await t.themes('error-required');
  site.status = 200;
  assert.deepEqual((await run()).got, ['failed', 'cached', 0]);
  await report();
  await why.getByText('필수 예상 오류 미발생: HTTP 403 /api/admin').waitFor();
  site.status = 500;
  assert.deepEqual((await run()).got, ['failed', 'cached', 0]);
  await report();
  await why.getByText('필수 예상 오류 미발생: HTTP 403 /api/admin').waitFor();
  await why.getByText('예상하지 않은 오류 1건이 나서 실패로 처리했습니다.').waitFor();
  await noToast();
  await t.narrow('9e-error-policy-both');
  await t.themes('error-both');
  ok('필수 403: 실제로 403이면 통과, 200이면 실패, 500이면 두 이유를 함께 표시. 편집기는 키보드로 조작');

  // 4. 설정 토글
  await qa((i) => window.qa.updateCase({ caseId: i.caseId, title: '상품 목록에서 상세로 이동', steps: '', expected: '', path: '', expectedErrors: [] }), ids);
  const toggle = async (box, on) => { await nav('설정'); await box.setChecked(on); await saveSettings(); };
  site.status = 403;
  assert.equal((await run()).status, 'failed');
  await toggle(policy.client, false);
  assert.deepEqual((await run()).got, ['passed', 'cached', 0]);
  await toggle(policy.log, true);
  assert.equal((await run()).status, 'passed', '브라우저가 403에 붙인 콘솔 문구로 실패하면 안 된다');
  site.log = true;
  const logged = await run();
  assert.deepEqual([logged.got, logged.errorVerdict.unexpected], [['failed', 'cached', 0], 1]);
  await nav('설정');
  await noToast();
  await policy.log.scrollIntoViewIfNeeded();
  await shot('9f-error-policy-settings');
  await t.themes('error-settings');
  await t.narrow('9g-error-policy-settings-narrow');
  await toggle(policy.log, false);
  assert.equal((await run()).status, 'passed');
  ok('4xx와 console.error 기준을 끄고 켜면 같은 캐시의 판정이 바뀌고, 브라우저가 만든 문구는 세지 않음');

  // 5. 판정에서 뺀 브라우저 문구의 비교. 이전 버전의 기록에는 표시가 없다.
  Object.assign(site, { status: 200, log: false });
  await run();
  site.cors = await t.serve((_req, res) => res.end('{}'));
  const lane = page.getByRole('group', { name: '직전 비교' });
  /** 외부 연결 실패(network) 1종은 원래대로 비교하고, 콘솔 문구만 달라진다. 비교 줄의 숫자와 콘솔 탭의 줄 배지를 함께 본다. */
  const compared = async (counts, badge) => {
    await report();
    await lane.getByText(`새 오류 ${counts[0]}종`, { exact: true }).waitFor();
    await lane.getByText(`기존 오류 ${counts[1]}종 · 사라진 오류 ${counts[2]}종`).waitFor();
    const tab = page.getByRole('tab', { name: /^Console 에러 \(1\)/ });
    await tab.click();
    assert.ok(!(await tab.innerText()).includes('새 오류'));
    const line = page.getByRole('tabpanel');
    await line.getByText(/blocked by CORS policy/).waitFor();
    assert.deepEqual([await line.getByText('새 오류', { exact: true }).count(), await line.getByText('기존 오류', { exact: true }).count(), await line.getByText(/판정 제외/).count()], badge);
  };
  const unmark = (id) => db((d) => d.prepare("UPDATE run_results SET diagnostics_json = replace(diagnostics_json, ',\"exempt\":\"browser_message\"', '') WHERE id = ?").run(id));
  const blocked = await run();
  assert.equal(blocked.status, 'passed');
  await compared([1, 0, 0], [0, 0, 1]);
  await noToast();
  await page.getByRole('tabpanel').scrollIntoViewIfNeeded();
  await shot('9j-error-policy-browser-message');
  assert.equal(unmark(blocked.id).changes, 1);
  await run();
  await compared([0, 1, 0], [0, 0, 1]);
  const last = await run();
  unmark(last.id);
  assert.ok(!(await qa((id) => window.qa.getResult({ resultId: id }), last.id)).diagnostics.some((d) => d.exempt));
  await nav(/통합 대시보드/);
  await compared([0, 2, 0], [0, 1, 0]);
  site.cors = '';
  ok('브라우저가 남긴 CORS 문구는 새 오류도 사라진 오류도 아니고, 표시가 없던 예전 기록과 비교해도 배지와 숫자가 맞음');

  // 6. 손상된 규칙
  await t.close();
  db((d) => d.prepare("UPDATE test_cases SET expected_errors_json = '{깨짐'").run());
  const again = await t.open();
  await again.getByRole('navigation').getByRole('button', { name: /쇼핑몰/ }).click();
  await again.getByRole('button', { name: 'TC-01 예상 오류 손상' }).waitFor();
  const { runId } = await qa((i) => window.qa.startRun({ siteId: i.siteId, envId: i.envId, caseIds: [i.caseId], viewports: ['pc'], headed: false }), ids);
  await t.ended(runId);
  assert.equal(await qa(async (id) => (await window.qa.getRun({ runId: id })).results[0].status, runId), 'error');
  await again.getByRole('navigation').getByRole('button', { name: /쇼핑몰/ }).click();
  await again.getByRole('button', { name: 'TC-01 예상 오류 손상' }).click();
  await again.getByText('저장된 규칙이 손상되어 읽을 수 없습니다.').waitFor();
  await shot('9h-error-policy-damaged');
  await t.themes('error-damaged');
  await again.getByRole('button', { name: '규칙 비우고 새로 작성' }).click();
  await again.getByRole('dialog').getByRole('button', { name: '저장' }).click();
  await again.getByRole('button', { name: 'TC-01 예상 오류 손상' }).waitFor({ state: 'detached' });
  assert.deepEqual(await rules(), []);
  ok('손상된 규칙: 앱은 열리고, 케이스는 실행하지 않고 오류로 끝나며, 편집기에서 새로 작성');
});
