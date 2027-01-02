// 패키징된 앱을 실제로 실행해 확인한다. 먼저 `npm run dist:win`으로 exe를 만들고 `npm run test:packaged`로 돌린다(오래 걸려 test:e2e에는 넣지 않았다).
// [빌드 폴더] release/win-unpacked  [복사본] 저장소 밖, 한글과 공백이 든 경로로 복사한 win-unpacked  [포터블] 같은 경로로 복사한 포터블 exe
// 설치형 exe는 이 PC의 바로 가기와 레지스트리를 바꾸므로 실행하지 않는다.
// 모의 LLM, 모의 CLI, 픽스처 사이트만 쓴다. 데이터는 임시 폴더에 두고, 이 PC의 실제 앱 데이터가 그대로인지 이름과 수정 시각으로 확인한다.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startMockLlm } from '../fixtures/mock-llm.mjs';
import { startFixture } from '../fixtures/server.mjs';
import { addProfile, e2e, KEY, plainFiles, poll, root, sessionFile } from './e2e-helpers.mjs';
import { launchPackaged, processesUnder } from './packaged-app.mjs';

const release = join(root, 'release');
const { version } = JSON.parse(readFileSync(join(root, 'packages/desktop/package.json'), 'utf8'));
const unpacked = join(release, 'win-unpacked');
const portable = `QA-Pilot-Portable-${version}.exe`;
if (!existsSync(join(release, portable))) throw new Error('release/에 exe가 없습니다. 먼저 npm run dist:win을 실행해 주세요.');

/** AppData에서 이 앱의 것으로 보이는 폴더의 파일 이름과 수정 시각. 내용은 읽지 않는다. */
const realData = () => [process.env.APPDATA, process.env.LOCALAPPDATA].flatMap((base) => readdirSync(base).filter((n) => /qa.?pilot/i.test(n)).flatMap((n) =>
  ['', ...readdirSync(join(base, n), { recursive: true })].map((f) => join(base, n, f)).map((f) => `${f} ${statSync(f).mtimeMs}`))).sort();

const check = (label, prepare) => {
  let exe;
  let env;
  return e2e({ name: 'packaged', label, timeout: 40_000, launch: (e) => { env = e; return launchPackaged(exe, e); } }, async (t) => {
    const { tmp, dataDir, ok, nav, qa } = t;
    const place = prepare(tmp);
    exe = place.exe;
    const ours = () => processesUnder([tmp, ...(place.dir ? [place.dir] : [])]);
    const gone = (what) => poll(() => ours().length === 0, `${what} 프로세스가 남았다`, 15_000, 500);
    const site = t.use(await startFixture());
    const llm = t.use(await startMockLlm());

    // 1. 기동
    let started = Date.now();
    let page = await t.open();
    started = Date.now() - started;
    // 붙기 전에 난 화면 오류도 잡히도록 다시 읽는다.
    await page.reload();
    await page.getByRole('heading', { name: '테스트할 웹 주소를 입력해 시작하세요' }).waitFor();
    assert.match(await page.locator('header').innerText(), new RegExp(`QA Pilot\\s*v${version.replaceAll('.', '\\.')}\\s`));
    assert.ok(!(await page.locator('body').innerText()).includes('MVP'));
    const info = await t.app.evaluate(({ app, BrowserWindow }) => ({ packaged: app.isPackaged, name: app.getName(), version: app.getVersion(), userData: app.getPath('userData'), session: app.getPath('sessionData'), path: app.getAppPath(), title: BrowserWindow.getAllWindows()[0].getTitle() }));
    assert.deepEqual([info.packaged, info.name, info.version, info.userData, info.session, info.title], [true, 'QA Pilot', version, dataDir, dataDir, 'QA Pilot']);
    assert.ok(info.path.endsWith('app.asar') && info.path.startsWith(root) === Boolean(place.dir), info.path);
    assert.equal(t.db((d) => d.prepare('PRAGMA user_version').get().user_version), 8);
    ok(`기동 ${(started / 1000).toFixed(1)}초, 타이틀바 v${version}, SQLite v8 생성, 데이터는 지정한 폴더`);

    // 2. API 키 저장 → 스캔 → 실행
    await nav(/설정/);
    await page.getByLabel('기본 프로바이더').selectOption('openai');
    await page.getByLabel('API 주소 (Base URL)').fill(llm.url);
    await page.getByLabel('API Key (로컬 암호화 보관)').fill(KEY);
    await page.getByLabel('기본 모델 (실행)').fill('mock-model');
    await page.getByLabel('초안용 저비용 모델').fill('mock-draft');
    await page.getByLabel('기본으로 브라우저를 보며 실행').uncheck();
    await page.getByRole('button', { name: '저장 후 연결 테스트' }).click();
    await page.getByText('mock-model 연결에 성공했습니다.').waitFor();
    await nav(/새 URL 추가/);
    await page.getByLabel('사이트 URL').fill(site.url);
    await page.getByRole('button', { name: 'URL 스캔 & 시작' }).click();
    await page.getByText('TC-03').waitFor();
    await page.getByRole('button', { name: /선택 실행 \(3\)/ }).click();
    await page.getByRole('heading', { name: /^TC-02 ·/ }).waitFor({ timeout: 90_000 });
    await page.getByText(/\[500 Internal Server Error\] POST/).first().waitFor();
    assert.deepEqual((await qa(() => window.qa.getRun({ runId: 1 }))).results.map((r) => r.status), ['passed', 'failed', 'passed']);
    const shot = page.locator('img[alt^="Step"]');
    assert.match(await shot.getAttribute('src'), /^qa-shot:/);
    assert.equal(await shot.evaluate((i) => i.decode().then(() => i.naturalWidth)), 1440);
    if (place.shot) await t.shot('15-packaged-report');
    ok('스캔 → 초안 3건 → PC의 Chrome/Edge로 실행 → 결과 저장, 리포트에 스크린샷(qa-shot://)');

    // 3. 캐시 재실행과 내보내기
    const expenses = `${site.url}/api/expenses`;
    for (const i of await (await fetch(expenses)).json()) if (i.title === '택시') await fetch(`${expenses}/${i.id}`, { method: 'DELETE' });
    const before = llm.requests.length;
    const envId = await qa(async () => (await window.qa.getState()).sites[0].envs[0].id);
    const again = await qa((id) => window.qa.startRun({ siteId: 1, envId: id, caseIds: [1, 3], viewports: ['pc'], headed: false }), envId);
    await t.ended(again.runId);
    const cached = await qa((id) => window.qa.getRun({ runId: id }), again.runId);
    assert.deepEqual(cached.results.map((r) => [r.status, r.executionMode, r.llmCalls]), [['passed', 'cached', 0], ['passed', 'cached', 0]]);
    assert.equal(llm.requests.length, before);
    await nav(/월간 가계부/);
    const save = (file) => t.app.evaluate(({ dialog }, f) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: f }); }, file);
    await save(join(tmp, 'qa-spec.md'));
    await page.getByRole('button', { name: '내보내기', exact: true }).click();
    await poll(() => existsSync(join(tmp, 'qa-spec.md')), 'qa-spec.md가 저장되지 않았다');
    assert.match(readFileSync(join(tmp, 'qa-spec.md'), 'utf8'), /TC-03: 상품 목록에서 상세로 이동/);
    await save(join(tmp, 'site.spec.ts'));
    await page.getByRole('button', { name: 'Playwright .spec.ts 내보내기' }).click();
    await page.getByRole('button', { name: '.spec.ts 파일 저장' }).click();
    await poll(() => existsSync(join(tmp, 'site.spec.ts')), '.spec.ts가 저장되지 않았다');
    assert.match(readFileSync(join(tmp, 'site.spec.ts'), 'utf8'), /@playwright\/test[\s\S]*상품 목록에서 상세로 이동/);
    await page.keyboard.press('Escape');
    ok('캐시 재실행 2건 통과(LLM 0회), qa-spec.md와 Playwright .spec.ts 내보내기');

    // 4. 로그인 창과 암호화된 세션
    await addProfile(page, '회원');
    await page.getByRole('button', { name: '회원 로그인', exact: true }).click();
    await page.getByText('로그인 창이 열려 있습니다.').waitFor();
    await page.waitForTimeout(2500);
    await page.getByRole('button', { name: '로그인 완료 · 저장' }).click();
    await page.getByText('🔐 저장됨').waitFor();
    const [saved] = await qa(async () => (await window.qa.getState()).sites[0].envs);
    const cookie = 'packaged-fake-cookie-0123456789';
    await t.addCookie(sessionFile(dataDir, 1, saved.key, saved.sessionKey), { name: 'auth', value: cookie, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' });
    assert.deepEqual(t.app.mainErrors, [], 'main 프로세스 오류가 없어야 한다');
    await t.close();
    await gone('껐을 때 앱이나 브라우저');
    assert.deepEqual(plainFiles(dataDir, [KEY, cookie]), [], '데이터 폴더에 평문 비밀 값이 없어야 한다');
    ok('로그인 창 → 세션 암호화 저장, 데이터 폴더에 평문 키와 쿠키 없음, 종료 후 남은 프로세스 없음');

    // 5. 다시 켜기 → 로컬 CLI
    page = await t.open();
    await page.getByText('등록된 1개 사이트의 최근 자동 검증 현황').waitFor();
    await nav(/월간 가계부/);
    await page.getByText('🔐 저장됨').waitFor();
    await nav(/설정/);
    await page.getByRole('button', { name: '저장 후 연결 테스트' }).click();
    await page.getByText('mock-model 연결에 성공했습니다.').waitFor();
    assert.equal(llm.requests.at(-1).auth, `Bearer ${KEY}`);
    const shim = join(tmp, '모의 ai.cmd');
    writeFileSync(shim, `@"${process.execPath}" "${join(root, 'fixtures/mock-cli.mjs')}" %*\r\n`);
    await page.getByText('로컬 CLI', { exact: true }).click();
    await page.getByLabel('CLI 종류').selectOption('custom');
    await t.app.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }); }, shim);
    await page.getByRole('button', { name: '찾아보기' }).click();
    await page.getByText(/^설치됨/).waitFor();
    await page.getByLabel(/^인자/).fill('qa');
    await page.getByRole('button', { name: '저장 후 연결 테스트' }).click();
    await page.getByText('custom CLI (기본 모델) 연결에 성공했습니다.').waitFor();
    const calls = llm.requests.length;
    const cli = await qa((id) => window.qa.startRun({ siteId: 1, envId: id, caseIds: [3], viewports: ['pc'], headed: false, forceAi: true }), envId);
    await t.ended(cli.runId);
    const byCli = await qa((id) => window.qa.getRun({ runId: id }), cli.runId);
    assert.deepEqual([byCli.model, byCli.results.map((r) => [r.status, r.executionMode])], ['custom CLI (기본 모델)', [['passed', 'ai']]]);
    assert.equal(llm.requests.length, calls);
    assert.deepEqual(t.app.mainErrors, [], 'main 프로세스 오류가 없어야 한다');
    await t.close();
    await gone('CLI, 앱, 브라우저');
    assert.deepEqual(readdirSync(tmp).filter((n) => n.startsWith('qa-pilot-cli-')), [], 'CLI 임시 폴더가 남지 않아야 한다');
    ok('다시 켜도 사이트, 세션, API 키 유지. 로컬 CLI(모의)로 연결 테스트와 실행');

    // 6. 디버깅 포트 없이 사용자가 여는 그대로
    const child = spawn(exe, [], { env, stdio: 'ignore' });
    // 임시 폴더를 지우기 전에 끝나 있어야 하므로 기다린다. 포터블은 자식인 앱까지 끝낸다.
    t.defer(() => { if (child.exitCode === null && child.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' }); });
    const shown = await poll(() => ours().find((p) => p.endsWith(' QA Pilot')), '창이 뜨지 않았다', 60_000, 500);
    spawn('taskkill', ['/pid', shown.split(' ')[0]], { stdio: 'ignore' }); // /f가 없으면 창에 닫기를 보낸다.
    await gone('옵션 없이 연 앱');
    ok('옵션 없이 열고 창을 닫으면 모두 종료');
  });
};

const before = realData();
const far = (tmp) => { const dir = join(tmp, '한글 폴더 이름'); mkdirSync(dir); return dir; };
const passed = await Promise.all([
  check('빌드 폴더', () => ({ exe: join(unpacked, 'QA Pilot.exe'), dir: unpacked, shot: true })),
  check('복사본', (tmp) => { const dir = far(tmp); cpSync(unpacked, join(dir, 'QA Pilot'), { recursive: true }); return { exe: join(dir, 'QA Pilot', 'QA Pilot.exe') }; }),
  check('포터블', (tmp) => { const exe = join(far(tmp), portable); copyFileSync(join(release, portable), exe); return { exe }; }),
]);
assert.deepEqual(realData(), before, '이 PC의 실제 앱 데이터가 바뀌었다');
console.log('  ✓ 이 PC의 실제 앱 데이터 폴더는 이름과 수정 시각이 그대로');
if (passed.every(Boolean)) console.log('패키징된 앱 확인 통과');
