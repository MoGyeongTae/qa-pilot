// 패키징된 exe를 띄우고 붙는다. e2e-helpers의 launch로 쓴다.
// 포터블 exe는 임시 폴더에 푼 앱을 자식 프로세스로 띄워 Playwright의 _electron.launch가 붙지 못한다. 그래서 두 exe 모두 디버깅 포트로 붙는다:
// 화면은 --remote-debugging-port(CDP), main 프로세스는 --inspect.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { chromium } from 'playwright';
import { poll } from './e2e-helpers.mjs';

const freePort = async () => {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  s.close();
  await once(s, 'close');
  return port;
};
const json = (port, path) => fetch(`http://127.0.0.1:${port}${path}`).then((r) => r.json(), () => null);

/** main 프로세스의 인스펙터. errors에는 붙기 전에 남긴 것을 포함해 console.error와 처리하지 않은 예외가 쌓인다. */
async function inspect(port) {
  const [target] = await poll(() => json(port, '/json/list'), 'main 프로세스에 붙지 못했다');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await once(ws, 'open');
  const waiting = new Map();
  const errors = [];
  let id = 0;
  ws.addEventListener('message', ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) { waiting.get(m.id)(m); waiting.delete(m.id); }
    else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
  });
  ws.addEventListener('close', () => { for (const f of waiting.values()) f({ closed: true }); waiting.clear(); });
  const send = (method, params = {}) => new Promise((r) => { waiting.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
  await send('Runtime.enable');
  return { errors, send, close: () => ws.close() };
}

/** Playwright의 ElectronApplication 가운데 e2e-helpers가 쓰는 것만 같은 모양으로 돌려준다. */
export async function launchPackaged(exe, env) {
  const [main, renderer] = [await freePort(), await freePort()];
  const child = spawn(exe, [`--inspect=127.0.0.1:${main}`, `--remote-debugging-port=${renderer}`], { env, stdio: 'ignore' });
  const exited = once(child, 'exit');
  let node;
  try {
    node = await inspect(main);
    await poll(async () => (await json(renderer, '/json/list'))?.some((t) => t.type === 'page' && t.url.startsWith('file:')), '창이 뜨지 않았다');
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${renderer}`);
    const windows = () => browser.contexts().flatMap((c) => c.pages());
    return {
      mainErrors: node.errors,
      windows,
      firstWindow: async () => windows()[0],
      process: () => child,
      async evaluate(f, arg) {
        const expression = `(${f})(process.getBuiltinModule('node:module').createRequire(process.execPath)('electron'), ${JSON.stringify(arg)})`;
        const { closed, result } = await node.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        assert.ok(!closed, '앱이 이미 끝났다');
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
        return result.result.value;
      },
      /** 창을 닫아 사용자가 끄는 것과 같은 순서로 끝낸다. */
      async close() {
        await node.send('Runtime.evaluate', { expression: "setTimeout(() => process.getBuiltinModule('node:module').createRequire(process.execPath)('electron').BrowserWindow.getAllWindows().forEach((w) => w.close()))" });
        await browser.close().catch(() => {});
        // 디버거가 붙어 있으면 main이 끝나지 않고 기다린다.
        node.close();
        await exited;
      },
    };
  } catch (e) {
    node?.close();
    execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
    throw e;
  }
}

/** 실행 파일이 dirs 아래에 있거나 명령줄에 dirs가 들어 있는 프로세스. 사용자가 띄운 Chrome, Edge는 들어가지 않는다. */
export function processesUnder(dirs) {
  const script = `[Console]::OutputEncoding = [Text.Encoding]::UTF8; $d = ConvertFrom-Json $env:QA_DIRS; Get-CimInstance Win32_Process | Where-Object { $p = $_; $p.ProcessId -ne $PID -and @($d | Where-Object { ([string]$p.ExecutablePath).StartsWith($_, 'OrdinalIgnoreCase') -or ([string]$p.CommandLine).Contains($_) }).Count } | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.Name, (Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue).MainWindowTitle }`;
  return execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', env: { ...process.env, QA_DIRS: JSON.stringify(dirs) } }).split(/\r?\n/).filter(Boolean);
}
