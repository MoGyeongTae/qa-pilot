// E2E가 함께 쓰는 틀. 앱 실행과 정리, 자주 쓰는 조작, 캡처를 맡는다. 무엇을 확인하는지는 각 E2E에 둔다.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { _electron } from 'playwright';
import { listen } from '../fixtures/listen.mjs';
import { dumpRun } from './dump-run.mjs';
import { hiddenUserShot } from './hide-user.mjs';

export const root = join(import.meta.dirname, '..');
export const shots = join(root, '.artifacts/screenshots');
export const KEY = 'test-only-key-0123456789';
const desktop = join(root, 'packages/desktop');
const executablePath = createRequire(join(desktop, 'package.json'))('electron');
const hook = join(import.meta.dirname, 'os-theme-hook.cjs');
/** 마지막은 원래 테마다. 캡처한 뒤 화면이 처음 상태로 돌아온다. */
const THEMES = ['catppuccin-latte', 'warm-sand', 'github-dark', 'monokai', 'crimson-graphite', 'github-light'];
const launchDev = (env) => _electron.launch({ executablePath, args: ['-r', hook, desktop], env });
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** f가 참인 값을 돌려줄 때까지 되묻고 그 값을 돌려준다. waitForFunction은 비동기 조건의 결과를 기다리지 않으므로 이것을 쓴다. */
export async function poll(f, what, ms = 60_000, every = 100) {
  for (const end = Date.now() + ms; ; await sleep(every)) {
    const value = await f();
    if (value) return value;
    assert.ok(Date.now() < end, what);
  }
}

/** dir 아래에서 값이 하나라도 들어 있는 파일. UTF-8, UTF-16, base64(시작 위치 3가지)로 찾는다. 앱을 닫은 뒤에 부른다. 읽지 못한 파일이 있으면 던진다. */
export function plainFiles(dir, values) {
  const base64 = (v) => [0, 1, 2].map((n) => Buffer.from(Buffer.concat([Buffer.alloc(n), v]).toString('base64').slice(n ? 4 : 0, -4)));
  const forms = values.flatMap((s) => [Buffer.from(s), Buffer.from(s, 'utf16le')].flatMap((v) => [v, ...base64(v)]));
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && forms.some((x) => readFileSync(join(f.parentPath, f.name)).includes(x))).map((f) => f.name);
}

/**
 * E2E마다 쓰는 임시 폴더. 앱과 브라우저의 임시 폴더도 이곳이다.
 * Chromium은 임시 폴더 안에 소켓을 만드는데 소켓 경로는 macOS 104바이트, Linux 108바이트를 넘을 수 없다. macOS의 기본 임시 폴더는 길어서 넘을 수 있으므로 Windows가 아니면 /tmp에 짧게 만든다.
 * macOS의 /tmp는 링크라서, 프로세스의 인자와 비교할 수 있게 실제 경로로 바꾼다.
 */
const makeTmp = (name) => (process.platform === 'win32' ? mkdtempSync(join(tmpdir(), `qa-pilot-e2e-${name}-`)) : realpathSync(mkdtempSync('/tmp/qa-')));

/** `ps -o pid= -o args=`의 출력에서, 임시 폴더가 tmp인 앱이 띄운 브라우저의 메인 프로세스만 고른다. 자식은 --type=이 있고, 오류 수집기는 --user-data-dir이 없다. */
export const browserPids = (ps, tmp) => ps.split('\n').flatMap((line) => {
  const [, pid, args] = /^\s*(\d+)\s+(.*)$/.exec(line) ?? [];
  return pid && args.includes(`--user-data-dir=${tmp}/playwright_chromiumdev_profile-`) && !args.includes('--type=') ? [Number(pid)] : [];
});

/** 앱이 암호화한 세션 파일. B-7부터 사이트, 환경, 프로필마다 폴더가 따로 있다. */
export const sessionFile = (dataDir, siteId, envKey, profileKey) => join(dataDir, 'sessions', String(siteId), envKey, profileKey, 'storageState.enc');

/** 워크스페이스에서 세션 프로필을 새로 만들어 지금 환경에서 고른다. 세션 선택 창은 열려 있다. */
export async function addProfile(page, name, memo = '') {
  await page.getByRole('button', { name: /^세션 선택:/ }).click();
  await page.getByRole('button', { name: '+ 새 세션 프로필' }).click();
  const form = page.getByRole('dialog', { name: '새 세션 프로필' });
  await form.getByLabel('세션 이름').fill(name);
  await form.getByLabel('메모 (선택)').fill(memo);
  await form.getByRole('button', { name: '저장' }).click();
  await form.waitFor({ state: 'detached' });
}

/** fixtures에 있는 과거 버전의 표를 만든다. */
export const loadSchema = (d, ...names) => { for (const n of names) d.exec(readFileSync(join(root, 'fixtures', `${n}-schema.sql`), 'utf8')); };

/**
 * 임시 폴더를 만들어 body를 실행하고, 성공하든 실패하든 앱, 서버, 임시 폴더를 정리한다. 성공했는지를 돌려준다.
 * 실패하면 원래 오류와 마지막 실행, `<name>-failure.png`를 남기고 종료 코드를 1로 한다. body가 끝나면 renderer 오류가 없었는지도 확인한다.
 * - label: 한 파일에서 여러 흐름을 동시에 돌릴 때 출력 앞에 붙이는 이름
 * - done: 성공했을 때 출력할 문구
 * - timeout: 화면을 기다리는 기본 시간
 * - calm: 캡처하기 전에 알림이 사라질 때까지 기다릴지
 * - launch: 환경 변수를 받아 앱을 띄우는 함수. 기본은 개발용 Electron으로 빌드 결과를 연다. 패키징된 앱은 packaged-app.mjs의 것을 준다.
 * - missingShots: 스크린샷 파일을 일부러 없앤 E2E. 그 요청의 404는 renderer 오류로 치지 않는다.
 */
export async function e2e({ name, label = '', done, timeout = 20_000, calm = false, missingShots = false, launch = launchDev }, body) {
  const prefix = label && `[${label}] `;
  const tmp = makeTmp(name);
  const cleanups = [];
  const problems = [];
  let app;
  let page;
  const t = {
    tmp,
    dataDir: join(tmp, 'data'),
    get app() { return app; },
    get page() { return page; },
    ok: (msg) => console.log(`  ✓ ${prefix}${msg}`),
    /** 끝날 때 할 일을 맡긴다. 나중에 맡긴 것부터 한다. */
    defer: (f) => { cleanups.push(f); },
    /** close가 있는 서버를 받아 그대로 돌려주고, 끝날 때 닫는다. */
    use: (server) => { t.defer(() => server.close()); return server; },
    /** 요청 하나를 처리하는 함수로 서버를 띄우고 주소를 돌려준다. */
    async serve(handler) {
      const server = createServer(handler);
      const port = await listen(server);
      t.defer(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
      return `http://127.0.0.1:${port}/`;
    },
    /** 앱을 (다시) 띄운다. env의 QA_E2E_OS를 undefined로 하면 이 PC의 실제 OS 값을 쓴다. watch가 false면 renderer 오류를 모으지 않는다. */
    async open({ dataDir = t.dataDir, env = {}, watch = true } = {}) {
      await t.close();
      app = await launch({ ...process.env, QA_E2E_OS: 'light', QA_PILOT_DATA_DIR: dataDir, TEMP: tmp, TMP: tmp, TMPDIR: tmp, ...env });
      page = await app.firstWindow();
      page.setDefaultTimeout(timeout);
      if (watch) {
        page.on('pageerror', (e) => problems.push(e.message));
        page.on('console', (m) => m.type() === 'error' && !(missingShots && m.location().url.startsWith('qa-shot:')) && problems.push(m.text()));
      }
      return page;
    },
    async close() {
      const old = app;
      app = page = undefined;
      if (old) assert.ok(await close(old), '앱이 스스로 끝나지 않았다');
    },
    db(f, dataDir = t.dataDir) {
      mkdirSync(dataDir, { recursive: true });
      const d = new DatabaseSync(join(dataDir, 'qa-pilot.sqlite'));
      try { return f(d); } finally { d.close(); }
    },
    /** renderer에서 실행한다. 앱의 기능은 window.qa로 부른다. */
    qa: (f, arg) => page.evaluate(f, arg),
    /** 사람의 로그인을 대신해, 앱이 암호화한 세션 파일에 쿠키를 넣는다. */
    addCookie: (file, cookie) => app.evaluate(async ({ safeStorage }, [path, c]) => {
      const fs = process.getBuiltinModule('node:fs');
      const saved = JSON.parse(fs.readFileSync(path, 'utf8'));
      const state = JSON.parse((await safeStorage.decryptStringAsync(Buffer.from(saved.data, 'base64'))).result);
      state.cookies.push(c);
      fs.writeFileSync(path, JSON.stringify({ ...saved, data: (await safeStorage.encryptStringAsync(JSON.stringify(state))).toString('base64') }));
    }, [file, cookie]),
    /** 왼쪽 메뉴를 누른다. */
    nav: (item) => page.getByRole('navigation').getByRole('button', { name: item }).click(),
    /** 실행이 끝나고 화면의 진행 표시까지 사라질 때를 기다린다. */
    ended: (runId, ms) => poll(() => t.qa(async (id) => (await window.qa.getRun({ runId: id })).status !== 'running' && !(await window.qa.getState()).run, runId), '실행이 끝나지 않았다', ms),
    async shot(file) {
      if (calm) await page.locator('[role="alert"].fixed').waitFor({ state: 'detached' });
      await page.mouse.move(640, 5);
      await hiddenUserShot(page, join(shots, `${file}.png`));
    },
    /** QA_PILOT_SHOT_DIR을 지정했을 때만 지금 화면을 6종 테마로 캡처한다. */
    async themes(file) {
      const dir = process.env.QA_PILOT_SHOT_DIR;
      if (!dir) return;
      if (calm) await page.locator('[role="alert"].fixed').waitFor({ state: 'detached' });
      for (const theme of THEMES) {
        await t.qa((id) => { document.documentElement.dataset.theme = id; }, theme);
        await page.waitForTimeout(300);
        await hiddenUserShot(page, join(dir, `${file}-${theme}.png`));
      }
    },
    /** 창을 가장 작게 줄여도 가로로 넘치거나 글자가 잘리는 곳이 없는지 확인하고 캡처한다. during은 줄어든 창에서 더 확인할 것이다. */
    async narrow(file, during) {
      const size = (w, h) => app.evaluate(({ BrowserWindow }, s) => BrowserWindow.getAllWindows()[0].setSize(...s), [w, h]);
      await size(940, 640);
      await page.waitForFunction(() => innerWidth < 960);
      const cut = await t.qa(() => [document.documentElement, document.querySelector('main'), ...document.querySelectorAll('main .badge, main .tag, main .delta, main .chip, main .btn, main section, main article, main figure, main ul, main ol')]
        .filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => `${e.tagName} ${e.innerText.slice(0, 60)}`));
      await during?.();
      await t.shot(file);
      await size(1280, 840);
      await page.waitForFunction(() => innerWidth > 1200);
      assert.deepEqual(cut, [], '좁은 창에서 넘치는 곳이 없어야 한다');
    },
  };

  let passed = false;
  try {
    mkdirSync(shots, { recursive: true });
    await body(t);
    assert.deepEqual(problems, [], 'renderer 오류가 없어야 한다');
    passed = true;
  } catch (e) {
    console.error(prefix, e);
    if (page) {
      await dumpRun(app, prefix);
      await hiddenUserShot(page, join(shots, `${name}${label && `-${label}`}-failure.png`)).catch((e2) => console.error(`${prefix}실패한 화면을 캡처하지 못했습니다: ${e2.message}`));
    }
  } finally {
    t.defer(() => t.close());
    // 하나를 정리하지 못해도 나머지는 정리한다. 임시 폴더는 쓰는 것이 모두 닫힌 뒤에 지운다.
    for (const f of [...cleanups.reverse(), () => rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })]) {
      try { await f(); } catch (e) { passed = false; console.error(`${prefix}정리하지 못했습니다:`, e); }
    }
  }
  if (!passed) process.exitCode = 1;
  else if (done) console.log(done);
  return passed;
}

/** 앱을 끄고 스스로 끝났는지를 돌려준다. 끝나지 않으면 강제로 끝낸다. 화면이 멈춰 있어도 정리가 끝나야 한다. */
async function close(app) {
  const child = app.process();
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    // Windows에서는 셸이 앱을 띄우므로 자식까지 함께 끝낸다.
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f']);
    else child.kill('SIGKILL');
  }, 15_000);
  try { await app.close(); } finally { clearTimeout(timer); }
  return !late;
}
