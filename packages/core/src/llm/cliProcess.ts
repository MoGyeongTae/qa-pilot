import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { statSync } from 'node:fs';
import { extname, isAbsolute, join, normalize } from 'node:path';
import { abortReason } from '../abort.js';
import { redactText, truncate } from '../redact.js';
import { LlmError } from './types.js';

const WIN = process.platform === 'win32';
const system32 = (file: string) => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', file);
/** Windows에서 실행할 수 있는 CLI 파일 */
export const EXTENSIONS = ['.exe', '.cmd', '.bat', '.ps1'];
const MAX_OUTPUT = 8_000_000;

/** renderer나 설정에서 온 경로를 실행 전에 확인한다. */
export function checkExecutable(path: string): string {
  // eslint-disable-next-line no-control-regex
  if (!path || path.length > 1000 || /[\u0000-\u001f"]/.test(path) || !isAbsolute(path)) throw new LlmError('CLI 실행 파일은 전체 경로로 지정해 주세요.');
  if (/^[\\/]{2}/.test(path)) throw new LlmError('네트워크 경로의 CLI는 실행할 수 없습니다.');
  const file = normalize(path);
  if (WIN && !EXTENSIONS.includes(extname(file).toLowerCase())) throw new LlmError(`CLI 실행 파일은 ${EXTENSIONS.join(', ')} 중 하나여야 합니다.`);
  let ok = false;
  try {
    ok = statSync(file).isFile();
  } catch {
    /* 아래에서 처리 */
  }
  if (!ok) throw new LlmError('지정한 경로에서 CLI 실행 파일을 찾지 못했습니다. 설정에서 경로를 확인해 주세요.');
  return file;
}

// .ps1을 UTF-8로 실행하는 고정 스크립트. 대상 경로와 인자는 환경 변수의 JSON으로만 받아 PowerShell 문법으로 해석되지 않는다.
const PS_WRAPPER = [
  '$u = New-Object System.Text.UTF8Encoding $false',
  'try { [Console]::InputEncoding = $u } catch {}',
  'try { [Console]::OutputEncoding = $u } catch {}',
  '$OutputEncoding = $u',
  '$c = ConvertFrom-Json $env:QA_PILOT_PS_CALL',
  '$env:QA_PILOT_PS_CALL = $null',
  '$a = @($c.args)',
  '& $c.file @a',
  'exit $LASTEXITCODE',
].join('\n');

export interface CommandLine {
  file: string;
  args: string[];
  verbatim: boolean;
  env: Record<string, string>;
}

/** 실행 파일 종류에 맞는 호출을 만든다. 인자는 배열로 다루고, 안전하게 인용할 수 없는 문자는 거부한다. */
export function buildCommand(exe: string, args: string[]): CommandLine {
  // eslint-disable-next-line no-control-regex
  if (args.some((a) => /[\u0000-\u001f]/.test(a))) throw new LlmError('CLI 인자에 제어 문자를 넣을 수 없습니다.');
  const ext = WIN ? extname(exe).toLowerCase() : '';
  if (ext === '.cmd' || ext === '.bat') {
    // 큰따옴표 안에서도 cmd.exe가 해석하는 문자는 이 셋뿐이다. 이스케이프하지 않고 거부한다.
    if ([exe, ...args].some((a) => /["%!]/.test(a))) throw new LlmError('.cmd/.bat CLI의 경로와 인자에는 " % ! 문자를 쓸 수 없습니다.');
    const line = [exe, ...args].map((a) => `"${a.replace(/(\\+)$/, '$1$1')}"`).join(' ');
    return { file: system32('cmd.exe'), args: ['/d', '/v:off', '/s', '/c', `"${line}"`], verbatim: true, env: {} };
  }
  if (ext === '.ps1') {
    if (args.some((a) => !a || a.includes('"'))) throw new LlmError('.ps1 CLI의 인자에는 빈 값이나 큰따옴표를 쓸 수 없습니다. .cmd 또는 .exe를 지정해 주세요.');
    return {
      file: system32('WindowsPowerShell\\v1.0\\powershell.exe'),
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(PS_WRAPPER, 'utf16le').toString('base64')],
      verbatim: false,
      env: { QA_PILOT_PS_CALL: JSON.stringify({ file: exe, args }) },
    };
  }
  return { file: exe, args, verbatim: false, env: {} };
}

/** 오류에 붙일 CLI 출력. 색상 코드와 토큰·메일 주소를 지운다. */
export function safeDetail(text: string): string {
  // eslint-disable-next-line no-control-regex
  const plain = text.replace(/\u001b\[[\d;?]*[A-Za-z]/g, '').replace(/\s+/g, ' ').trim();
  return truncate(redactText(plain).replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '(메일 주소)').replace(/((?:key|token|secret|password|code)["']?\s*[=:]\s*["']?)[^\s"'&,]+/gi, '$1••••'), 300);
}

const active = new Map<ChildProcess, Promise<void>>();

function killTree(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  if (!WIN) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const killer = spawn(system32('taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    const done = () => { child.kill(); resolve(); };
    killer.on('error', done);
    killer.on('close', done);
  });
}

/** 앱 종료 시 남은 CLI를 모두 끝낸다. */
export async function killAllCli(): Promise<void> {
  await Promise.allSettled([...active].map(async ([child, closed]) => { await killTree(child); await closed; }));
}
// 정상 종료 절차를 거치지 못했을 때의 마지막 정리.
process.on('exit', () => {
  for (const child of active.keys()) {
    if (!child.pid) continue; // 시작하지 못한 프로세스
    if (WIN) spawnSync(system32('taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 3000 });
    else try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 이미 끝남 */ }
  }
});

export interface RunCliOptions {
  exe: string;
  args: string[];
  cwd: string;
  input?: string;
  env?: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
  /** 표준 출력 한 줄마다 호출된다. 예외를 던지면 CLI를 즉시 끝내고 그 예외로 실패한다. 주면 결과의 stdout은 비어 있다. */
  onLine?: (line: string) => void;
}

/** 부모 앱의 실행 환경을 넘기지 않는다. 로그인에 필요할 수 있는 나머지 변수는 그대로 둔다. */
function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(ELECTRON_|QA_PILOT_|NODE_OPTIONS$|CLAUDECODE$)/i.test(k)) env[k] = v;
  return { ...env, NO_COLOR: '1', ...extra };
}

export function runCli(o: RunCliOptions): Promise<{ code: number | null; stdout: string; stderr: string }> {
  if (o.signal?.aborted) return Promise.reject(abortReason(o.signal));
  const cmd = buildCommand(o.exe, o.args);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd.file, cmd.args, {
      cwd: o.cwd, env: childEnv({ ...o.env, ...cmd.env }), shell: false, windowsHide: true, detached: !WIN, windowsVerbatimArguments: cmd.verbatim, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out = new TextDecoder();
    const err = new TextDecoder();
    let stdout = '';
    let received = 0;
    let stderr = '';
    let pending = '';
    let failure: unknown;
    let markClosed!: () => void;
    active.set(child, new Promise<void>((r) => (markClosed = r)));

    const fail = (e: unknown) => {
      if (failure) return;
      failure = e;
      void killTree(child).then(() => setTimeout(() => finish(null), 2000).unref());
    };
    const onAbort = () => fail(abortReason(o.signal!));
    const timer = setTimeout(() => fail(new LlmError(`CLI가 ${Math.round(o.timeoutMs / 1000)}초 안에 응답하지 않아 중단했습니다.`)), o.timeoutMs);
    o.signal?.addEventListener('abort', onAbort, { once: true });

    let finished = false;
    const finish = (code: number | null) => {
      if (finished) return;
      if (!failure && pending) line(pending);
      finished = true;
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      active.delete(child);
      markClosed();
      for (const s of [child.stdin, child.stdout, child.stderr]) s.destroy();
      if (failure) reject(failure);
      else resolve({ code, stdout, stderr });
    };
    const line = (text: string) => {
      if (failure) return;
      try {
        o.onLine?.(text);
      } catch (e) {
        fail(e);
      }
    };
    child.stdout.on('data', (b: Buffer) => {
      const text = out.decode(b, { stream: true });
      if (!o.onLine) stdout += text;
      // 쌓지 않아도 센다. 출력을 멈추지 않는 CLI를 끝내는 한도이기도 하다.
      received += text.length;
      if (received > MAX_OUTPUT) return fail(new LlmError('CLI 출력이 너무 많아 중단했습니다.'));
      const lines = (pending + text).split(/\r?\n/);
      pending = lines.pop()!;
      lines.forEach(line);
    });
    child.stderr.on('data', (b: Buffer) => { stderr = (stderr + err.decode(b, { stream: true })).slice(-20_000); });
    child.stdin.on('error', () => {}); // 입력을 다 읽지 않고 끝나는 CLI는 종료 코드로 판단한다
    child.on('error', (e: NodeJS.ErrnoException) => { failure ??= new LlmError(`CLI를 실행하지 못했습니다. (${e.code ?? '알 수 없음'})`); finish(null); });
    child.on('close', (code) => finish(code));
    // 손자 프로세스가 출력 파이프를 붙잡고 있어도 본체가 끝나면 마무리한다.
    child.on('exit', (code) => setTimeout(() => finish(code), 3000).unref());
    child.stdin.end(o.input ?? '');
  });
}
