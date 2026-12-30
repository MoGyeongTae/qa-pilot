// 실제 Electron 앱을 띄워 첫 실행부터 리포트까지 확인하고 .artifacts/screenshots에 화면을 캡처한다.
// 픽스처 사이트와 모의 LLM만 사용하며, 임시 데이터 폴더를 쓰고 끝나면 지운다.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron } from 'playwright';
import { startMockLlm } from '../fixtures/mock-llm.mjs';
import { startFixture } from '../fixtures/server.mjs';
import { dumpRun } from './dump-run.mjs';
import { hiddenUserShot } from './hide-user.mjs';

const root = join(import.meta.dirname, '..');
const desktop = join(root, 'packages/desktop');
const shots = join(root, '.artifacts/screenshots');
mkdirSync(shots, { recursive: true });
const dataDir = mkdtempSync(join(tmpdir(), 'qa-pilot-e2e-'));
const KEY = 'test-only-key-0123456789';
const site = await startFixture();
const other = await startFixture();
const llm = await startMockLlm();
const executablePath = createRequire(join(desktop, 'package.json'))('electron');
const launch = () => _electron.launch({ executablePath, args: ['-r', join(import.meta.dirname, 'os-theme-hook.cjs'), desktop], env: { ...process.env, QA_E2E_OS: 'light', QA_PILOT_DATA_DIR: dataDir } });

let app;
const ok = (msg) => console.log(`  ✓ ${msg}`);
try {
  app = await launch();
  let page = await app.firstWindow();
  page.setDefaultTimeout(20_000);
  const problems = [];
  const watch = (p) => { p.on('pageerror', (e) => problems.push(e.message)); p.on('console', (m) => m.type() === 'error' && problems.push(m.text())); };
  watch(page);
  const shot = (name) => hiddenUserShot(page, join(shots, `${name}.png`));
  const nav = (name) => page.getByRole('navigation').getByRole('button', { name });

  // 1. 빈 화면
  await page.getByRole('heading', { name: '테스트할 웹 주소를 입력해 시작하세요' }).waitFor();
  assert.ok(existsSync(join(dataDir, 'qa-pilot.sqlite')), 'better-sqlite3가 Electron에서 DB를 만들어야 한다');
  const versions = await app.evaluate(() => ({ electron: process.versions.electron, node: process.versions.node }));
  ok(`Electron ${versions.electron} (Node ${versions.node})에서 better-sqlite3 로드, 빈 화면 표시`);
  await shot('1-zero-state');
  const exposed = await page.evaluate(() => ({ require: typeof globalThis.require, process: typeof globalThis.process, keys: Object.keys(window.qa).length }));
  assert.deepEqual([exposed.require, exposed.process], ['undefined', 'undefined']);
  const rejected = await page.evaluate(async () => {
    const tries = [() => window.qa.getSite({ siteId: '1 OR 1=1' }), () => window.qa.scan({ url: 'file:///c:/', include: [], exclude: [] }), () => window.qa.startRun({ siteId: 1, envId: 1, caseIds: [1], viewports: ['tv'], headed: false })];
    return Promise.all(tries.map((f) => f().then(() => false, () => true)));
  });
  assert.deepEqual(rejected, [true, true, true]);
  ok('renderer에 Node API 없음, 잘못된 IPC 입력 거부');

  // 5. 설정: 모의 LLM 연결
  await nav(/설정/).click();
  await page.getByLabel('기본 프로바이더').selectOption('openai');
  await page.getByLabel('API 주소 (Base URL)').fill(llm.url);
  await page.getByLabel('API Key (로컬 암호화 보관)').fill(KEY);
  await page.getByLabel('기본 모델 (실행)').fill('mock-model');
  await page.getByLabel('초안용 저비용 모델').fill('mock-draft');
  await page.getByLabel('기본으로 브라우저를 보며 실행').uncheck();
  await page.getByRole('button', { name: '저장 후 연결 테스트' }).click();
  await page.getByText('mock-model 연결에 성공했습니다.').waitFor();
  assert.ok(!JSON.stringify(await page.evaluate(() => window.qa.getState())).includes(KEY), 'renderer에 키가 넘어가면 안 된다');
  ok('설정 저장, 모의 LLM 연결, 키는 renderer로 돌아오지 않음');

  // 1→3. 스캔 → 사이트 자동 생성 → 초안
  await nav(/새 URL 추가/).click();
  await page.getByLabel('사이트 URL').fill(site.url);
  await page.getByRole('button', { name: 'URL 스캔 & 시작' }).click();
  await page.getByText(/토큰 0원\)/).waitFor();
  await shot('1b-scanning');
  await page.getByRole('heading', { name: '월간 가계부 (픽스처)' }).waitFor({ timeout: 60_000 });
  await page.getByText('TC-03').waitFor();
  assert.equal(llm.requests.filter((r) => r.body.response_format).length, 1);
  assert.equal(llm.requests.find((r) => r.body.response_format).body.model, 'mock-draft');
  assert.ok(site.requests.every((r) => r.startsWith('GET ')), '스캔은 읽기 전용이어야 한다');
  ok('스캔 → 사이트 자동 생성(제목·파비콘) → LLM 1회로 체크리스트 3건');

  // 케이스 추가·편집
  await page.getByLabel('새 QA 케이스').fill('로그인 후 마이페이지에 내 정보가 보인다');
  await page.getByRole('button', { name: '+ 케이스 추가' }).click();
  await page.getByRole('button', { name: 'TC-04 편집' }).click();
  await page.getByLabel('시작 경로').fill('/mypage');
  await page.getByRole('dialog').getByRole('button', { name: '저장' }).click();
  await page.getByRole('dialog').waitFor({ state: 'detached' });

  // qa-spec.md 내보내기 → 가져오기 (OS 파일 대화상자만 대체)
  const spec = join(dataDir, 'qa-spec.md');
  await app.evaluate(({ dialog }, file) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, spec);
  await page.getByRole('button', { name: '내보내기' }).click();
  await page.getByText('저장했습니다:').waitFor();
  writeFileSync(spec, readFileSync(spec, 'utf8').replace('상품 목록에서 상세로 이동', '상품 목록에서 상품 상세로 이동') + '- [ ] 무한 스크롤 확인\n');
  await page.getByRole('button', { name: 'qa-spec.md 가져오기' }).click();
  await page.getByText('가져오기 완료: 1개 추가, 4개 갱신').waitFor();
  await page.getByText('상품 목록에서 상품 상세로 이동').waitFor();
  ok('케이스 추가·편집, qa-spec.md 내보내기/가져오기');

  // 로그인 세션 (실제 브라우저 창이 잠깐 뜬다)
  await page.getByRole('button', { name: '로그인 세션 저장' }).click();
  await page.getByText('로그인 창이 열려 있습니다.').waitFor();
  await page.waitForTimeout(2500);
  await page.getByRole('button', { name: '로그인 완료 · 저장' }).click();
  await page.getByText('🔐 로그인 세션 저장됨').waitFor();
  const stateFile = join(dataDir, 'sessions/1/local/storageState.json');
  // 사람의 로그인을 대신해 쿠키를 넣어 재사용 여부를 확인한다.
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  state.cookies.push({ name: 'auth', value: '1', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' });
  writeFileSync(stateFile, JSON.stringify(state));
  ok('로그인 창 열기 → 세션 저장');

  // 3→4. 실행
  await page.getByRole('button', { name: /선택 실행 \(4\)/ }).click();
  await page.getByText(/실행 중 \(\d\/4\)/).waitFor();
  await shot('3b-running');
  await page.getByRole('heading', { name: /^TC-02 ·/ }).waitFor({ timeout: 90_000 });
  await page.getByText(/\[500 Internal Server Error\] POST/).first().waitFor();
  await page.getByText(/"amount":-5000/).waitFor();
  assert.ok(await page.locator('img[alt^="Step"]').evaluate((i) => i.decode().then(() => i.naturalWidth === 1440)), '스크린샷이 표시되어야 한다');
  await shot('4-report');
  await page.getByRole('tab', { name: /Console 에러 \([1-9]/ }).click();
  await page.getByText(/TypeError/).first().waitFor();
  await page.getByRole('tab', { name: /재현 스텝/ }).click();
  await page.getByText(/getByRole/).first().waitFor();
  ok('모의 LLM 실행 4건, 실패 리포트(스크린샷·500·TypeError·재현 스텝)');
  await page.getByRole('button', { name: '← 케이스 목록' }).click();
  await page.getByRole('button', { name: '통과 · 보기' }).nth(2).waitFor();
  await page.getByText('실행이 끝났습니다.').waitFor({ state: 'detached' });
  await shot('3-workspace');
  const saved = await page.evaluate(() => window.qa.getRun({ runId: 1 }));
  assert.deepEqual(saved.results.map((r) => r.status), ['passed', 'failed', 'passed', 'passed']);
  ok('저장한 세션으로 로그인 필요 케이스 통과');

  // Headed + 취소
  for (const code of ['TC-01', 'TC-02', 'TC-03', 'TC-04']) await page.getByLabel(new RegExp(code)).first().uncheck();
  await page.getByLabel(/TC-05/).first().check();
  await page.getByLabel(/Headed/).check();
  await page.getByRole('button', { name: /선택 실행 \(1\)/ }).click();
  await page.getByText('Headed 실행 중').waitFor();
  await page.getByText(/· [3-9]\. 계속 스크롤/).waitFor({ timeout: 40_000 });
  await page.getByRole('button', { name: '■ 중지' }).click();
  await page.getByText(/실행 중 \(/).waitFor({ state: 'detached' });
  assert.equal((await page.evaluate(() => window.qa.getRun({ runId: 2 }))).status, 'cancelled');
  await page.getByLabel(/TC-05/).first().uncheck();
  for (const code of ['TC-01', 'TC-02', 'TC-03', 'TC-04']) await page.getByLabel(new RegExp(code)).first().check();
  ok('Headed 실행과 중지');

  // 직접 등록 + 일괄 실행 + 대시보드
  await nav(/새 URL 추가/).click();
  await page.getByRole('button', { name: '+ 사이트 직접 등록' }).click();
  await page.getByLabel('사이트 이름').fill('쇼핑몰');
  await page.getByLabel('Local URL').fill(other.url);
  await page.getByRole('button', { name: '등록', exact: true }).click();
  await page.getByRole('heading', { name: '쇼핑몰' }).waitFor();
  await page.getByLabel('새 QA 케이스').fill('상품 목록에서 상품 상세로 이동');
  await page.getByRole('button', { name: '+ 케이스 추가' }).click();
  await page.getByRole('button', { name: 'TC-01 편집' }).click();
  await page.getByLabel('시작 경로').fill('/products');
  await page.getByRole('dialog').getByRole('button', { name: '저장' }).click();
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  // 앞선 실행이 추가한 항목을 지운다. 남아 있으면 캐시 재실행이 판별할 수 없어 '검증 불가'가 된다(e2e-cache에서 확인).
  const expenses = new URL('/api/expenses', site.url);
  for (const i of await (await fetch(expenses)).json()) if (i.title === '택시') await fetch(`${expenses}/${i.id}`, { method: 'DELETE' });
  await nav(/통합 대시보드/).click();
  await page.getByRole('button', { name: /전체 사이트 일괄 QA/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: '실행' }).click();
  await page.getByText(/실행 중 \(\d\/5\)/).waitFor();
  await page.getByRole('heading', { name: /^TC-02 ·/ }).waitFor({ timeout: 90_000 });
  await nav(/통합 대시보드/).click();
  await page.getByRole('region', { name: '실패 · 회귀 확인' }).getByText(/월간 가계부 \(픽스처\) · TC-02/).waitFor();
  await page.getByText('80.0%').waitFor();
  await shot('2-dashboard');
  await nav(/설정/).click();
  await shot('5-settings');
  ok('직접 등록, 전체 일괄 QA(2개 사이트 5건), 실패 패널과 통과율');

  // 재시작 후 유지 + 비밀 점검
  await app.close();
  const plain = readdirSync(dataDir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile())
    .filter((f) => { try { return readFileSync(join(f.parentPath, f.name)).includes(KEY); } catch { return false; } });
  assert.deepEqual(plain.map((f) => f.name), [], '데이터 폴더에 평문 키가 있으면 안 된다');
  assert.ok(existsSync(join(dataDir, 'secrets.json')));
  app = await launch();
  page = await app.firstWindow();
  watch(page);
  await page.getByText('등록된 2개 사이트의 최근 자동 검증 현황').waitFor();
  await nav(/설정/).click();
  await page.getByRole('button', { name: '저장 후 연결 테스트' }).click();
  await page.getByText('mock-model 연결에 성공했습니다.').waitFor();
  assert.equal(llm.requests.at(-1).auth, `Bearer ${KEY}`);
  ok('재시작 후 데이터·암호화된 키 유지, 데이터 폴더에 평문 키 없음');
  assert.deepEqual(problems, [], 'renderer 오류가 없어야 한다');
  console.log('E2E 통과');
} catch (e) {
  await dumpRun(app);
  throw e;
} finally {
  await app?.close().catch(() => {});
  await Promise.all([site.close(), other.close(), llm.close()]);
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
