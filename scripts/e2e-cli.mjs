// API Key 없이 로컬 CLI 연결만으로 스캔 → 초안 → 실행 → 리포트가 되는지 실제 Electron 앱으로 확인한다.
// 모의 CLI(fixtures/mock-cli.mjs)만 호출한다. 설치된 실제 CLI에는 --version 외에 아무것도 보내지 않는다.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { _electron } from 'playwright';
import { startFixture } from '../fixtures/server.mjs';
import { dumpRun } from './dump-run.mjs';
import { hiddenUserShot } from './hide-user.mjs';

const root = join(import.meta.dirname, '..');
const desktop = join(root, 'packages/desktop');
const shots = join(root, '.artifacts/screenshots');
const tmp = mkdtempSync(join(tmpdir(), 'qa-pilot-e2e-cli-'));
const dataDir = join(tmp, 'data');
const tools = join(tmp, '모의 도구 폴더');
mkdirSync(tools);
const mock = join(root, 'fixtures/mock-cli.mjs');
const shim = join(tools, process.platform === 'win32' ? '모의 ai.cmd' : 'mock-ai');
if (process.platform === 'win32') writeFileSync(shim, `@"${process.execPath}" "${mock}" %*\r\n`);
else writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${mock}" "$@"\n`, { mode: 0o755 });

const site = await startFixture();
const executablePath = createRequire(join(desktop, 'package.json'))('electron');
const launch = () => _electron.launch({ executablePath, args: ['-r', join(import.meta.dirname, 'os-theme-hook.cjs'), desktop], env: { ...process.env, QA_E2E_OS: 'light', QA_PILOT_DATA_DIR: dataDir } });
const settings = (f) => {
  const db = new DatabaseSync(join(dataDir, 'qa-pilot.sqlite'));
  try { return f(db); } finally { db.close(); }
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (f, ms) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (f()) return true; return false; };

let app;
const ok = (msg) => console.log(`  ✓ ${msg}`);
try {
  // 이전 버전이 저장한 설정(새 항목 없음)을 만든다.
  app = await launch();
  let page = await app.firstWindow();
  await page.getByText('API (Claude) · API Key 필요').waitFor();
  const old = (await page.evaluate(() => window.qa.getState())).settings;
  await app.close();
  delete old.connection;
  delete old.cli;
  settings((db) => db.prepare("INSERT INTO app_settings (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify({ ...old, provider: 'openai', openaiBaseUrl: 'http://127.0.0.1:9/v1', maxSteps: 7 })));

  app = await launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(20_000);
  const problems = [];
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
  const nav = (name) => page.getByRole('navigation').getByRole('button', { name });
  const shot = (name) => hiddenUserShot(page, join(shots, `${name}.png`));
  await page.getByText('API (OpenAI 호환)').waitFor();
  const migrated = (await page.evaluate(() => window.qa.getState())).settings;
  assert.deepEqual([migrated.maxSteps, migrated.openaiBaseUrl, migrated.connection, migrated.cli.preset], [7, 'http://127.0.0.1:9/v1', 'api', 'gemini']);
  ok('이전 설정을 유지한 채 API 방식으로 시작');

  // renderer가 보낸 경로·인자는 main이 검증한다.
  const errors = await page.evaluate(async () => {
    const { settings: s } = await window.qa.getState();
    const cli = (patch) => window.qa.saveSettings({ ...s, connection: 'cli', cli: { ...s.cli, preset: 'custom', ...patch } }).then(() => '저장됨', (e) => e.message);
    const at = (custom) => ({ paths: { ...s.cli.paths, custom } });
    return Promise.all([cli(at('calc.exe')), cli(at('\\\\server\\share\\x.exe')), cli(at('C:\\Windows\\win.ini')), cli({ customArgs: ['--yolo'] }), cli({ customArgs: ['{prompt}'] }), cli({ models: { ...s.cli.models, custom: '--flag & calc' } }), cli({ preset: '../evil' })]);
  });
  assert.ok(errors.every((e) => e !== '저장됨'), errors.join(' / '));
  ok('잘못된 CLI 경로·인자·모델명 거부');

  await nav(/설정/).click();
  await page.getByText('로컬 CLI', { exact: true }).click();
  await page.getByLabel('CLI 종류').selectOption('gemini');
  await page.getByText(/^(설치됨|찾지 못함|확인 필요)/).waitFor({ timeout: 40_000 });
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await page.getByText('설정을 이 PC에 저장했습니다.').waitFor();
  await page.getByText(/^로컬 CLI \(gemini\)/).waitFor();
  await page.getByText('설정을 이 PC에 저장했습니다.').waitFor({ state: 'detached' });
  await shot('5b-settings-cli');
  await page.getByLabel('CLI 종류').selectOption('custom');
  await page.getByText('QA Pilot이 도구를 끌 수 없습니다').waitFor();
  await app.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }); }, shim);
  await page.getByRole('button', { name: '찾아보기' }).click();
  await page.getByText(/^설치됨/).waitFor();
  await page.getByLabel(/^인자/).fill('qa');
  await shot('5c-settings-cli-custom');
  await page.getByLabel('기본으로 브라우저를 보며 실행').uncheck();
  await page.getByRole('button', { name: '저장 후 연결 테스트' }).click();
  await page.getByText('custom CLI (기본 모델) 연결에 성공했습니다.').waitFor();
  await page.getByText('로컬 CLI (사용자 지정)').waitFor();
  assert.ok(!existsSync(join(dataDir, 'secrets.json')), 'API Key를 등록하지 않은 상태여야 한다');
  ok('사용자 지정 CLI(.cmd, 공백·한글 경로) 연결 테스트, 배지 표시');

  await nav(/새 URL 추가/).click();
  await page.getByLabel('사이트 URL').fill(site.url);
  await page.getByRole('button', { name: 'URL 스캔 & 시작' }).click();
  await page.getByText('TC-03').waitFor({ timeout: 60_000 });
  ok('API Key 없이 스캔 → 체크리스트 초안 3건');

  await page.getByRole('button', { name: /선택 실행 \(3\)/ }).click();
  await page.getByRole('heading', { name: '실행 리포트 · TC-02 실패' }).waitFor({ timeout: 90_000 });
  await page.getByText(/\[500 Internal Server Error\] POST/).first().waitFor();
  const run = await page.evaluate(() => window.qa.getRun({ runId: 1 }));
  assert.deepEqual(run.results.map((r) => r.status), ['passed', 'failed', 'passed']);
  assert.equal(run.model, 'custom CLI (기본 모델)');
  ok(`API Key 없이 실행 3건 → 리포트 (케이스당 ${run.results.map((r) => `${(r.durationMs / 1000).toFixed(1)}초`).join(', ')}, 모의 CLI)`);

  // 앱을 끄면 멈춰 있는 CLI와 그 자식도 끝난다.
  const pidFile = join(tmp, 'pids');
  await nav(/설정/).click();
  await page.getByLabel(/^인자/).fill(`hang\n${pidFile}`);
  await page.getByRole('button', { name: '저장 후 연결 테스트' }).click();
  assert.ok(await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').endsWith(']'), 15_000));
  const pids = JSON.parse(readFileSync(pidFile, 'utf8'));
  assert.deepEqual(pids.map(alive), [true, true]);
  await app.close();
  assert.ok(await until(() => !pids.some(alive), 8000), '앱 종료 후 CLI 프로세스가 남으면 안 된다');
  ok('앱 종료 시 CLI 자식·손자 프로세스 정리');
  assert.deepEqual(problems, [], 'renderer 오류가 없어야 한다');
  console.log('로컬 CLI E2E 통과');
} catch (e) {
  await dumpRun(app);
  throw e;
} finally {
  await app?.close().catch(() => {});
  await site.close();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
