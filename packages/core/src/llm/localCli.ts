import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CliFormatError, parseStructured, unescapeAt } from './cliParse.js';
import { checkCliModel, CLI_CALLS, findCli, type CliPreset, type CliUsage } from './cliPresets.js';
import { checkExecutable, killAllCli, runCli, safeDetail } from './cliProcess.js';
import { toolCallSchema } from './structured.js';
import { LlmError, type ChatMessage, type JsonSchema, type LlmProvider, type LlmRequest, type LlmResponse } from './types.js';

export interface LocalCliConfig {
  preset: CliPreset;
  /** 비우면 자동으로 찾는다. */
  path?: string;
  /** 비우면 CLI의 기본 모델을 쓴다. */
  model?: string;
  /** custom 전용 인자 템플릿 */
  customArgs?: string[];
  /** CLI 호출 한 번의 제한 시간 */
  timeoutMs?: number;
  /** 형식이 틀린 답을 다시 요청할 횟수. 기본 1. */
  maxRetries?: number;
}

// ── 전용 임시 폴더 ──
// CLI가 작업 폴더마다 기록을 남기므로, 앱 실행 동안 같은 폴더를 비워 가며 다시 쓴다.
let sessionDir: string | null = null;
const inUse = new Set<string>();
function acquireDir(preset: string): { work: string; conf: string; release: () => void } {
  if (!sessionDir) {
    sessionDir = mkdtempSync(join(realpathSync.native(tmpdir()), 'qa-pilot-cli-'));
    process.once('exit', removeSession);
  }
  let n = 1;
  let name: string;
  let base: string;
  for (; ; n++) {
    name = `${preset}-${n}`;
    base = join(sessionDir, name);
    if (inUse.has(name)) continue;
    try {
      rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      break;
    } catch (e) {
      if (n > 20) throw e; // 다른 프로그램이 붙잡고 있는 폴더는 건너뛴다
    }
  }
  const work = join(base, 'work');
  const conf = join(base, 'conf');
  mkdirSync(work, { recursive: true });
  mkdirSync(conf);
  inUse.add(name);
  return { work, conf, release: () => void inUse.delete(name) };
}
function removeSession() {
  if (!sessionDir) return;
  try {
    rmSync(sessionDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    /* 임시 폴더라 남아도 해가 없다 */
  }
  sessionDir = null;
}
/** 실행 중인 CLI를 모두 끝내고 임시 폴더를 지운다. 앱 종료 시 호출한다. */
export async function disposeLocalCli(): Promise<void> {
  await killAllCli();
  removeSession();
}

export function resolveCli(preset: CliPreset, path = ''): string {
  if (path) return checkExecutable(path);
  const found = findCli(preset);
  if (found) return checkExecutable(found);
  throw new LlmError(preset === 'custom' ? '사용자 지정 CLI의 실행 파일 경로를 입력해 주세요.' : `${preset} CLI를 찾지 못했습니다. 설치하거나 설정에서 실행 파일 경로를 지정해 주세요.`);
}

export interface CliStatus { preset: CliPreset; path: string | null; version: string | null; error: string | null }
/** 설치 여부와 버전을 확인한다. AI는 호출하지 않는다. */
export async function detectCli(preset: CliPreset, path = '', signal?: AbortSignal): Promise<CliStatus> {
  let exe: string;
  try {
    exe = resolveCli(preset, path);
  } catch (e) {
    return { preset, path: null, version: null, error: (e as Error).message };
  }
  // 사용자 지정 실행 파일은 --version이 무엇을 할지 모르므로 실행하지 않는다.
  if (preset === 'custom') return { preset, path: exe, version: null, error: null };
  const dir = acquireDir('detect');
  try {
    const r = await runCli({ exe, args: ['--version'], cwd: dir.work, timeoutMs: 20_000, ...(signal ? { signal } : {}) });
    const version = /\d+\.\d+(?:\.\d+)?[\w.-]*/.exec(r.stdout)?.[0] ?? null;
    return { preset, path: exe, version, error: version && r.code === 0 ? null : '버전을 확인하지 못했습니다.' };
  } catch (e) {
    return { preset, path: exe, version: null, error: (e as Error).message };
  } finally {
    dir.release();
  }
}

// ── 프롬프트 ──
export function buildCliPrompt(req: LlmRequest, schema: JsonSchema | null, correction = ''): string {
  // 구분 태그에 난수를 넣어 페이지 내용이 대화 구조를 흉내 내지 못하게 한다.
  const tag = `msg_${randomBytes(6).toString('hex')}`;
  const wrap = (role: string, text: string) => `<${tag} role="${role}">\n${text}\n</${tag}>`;
  const render = (m: ChatMessage): string => {
    if (m.role === 'user') return wrap('user', m.text);
    if (m.role === 'assistant') return wrap('assistant', m.toolCalls.length ? JSON.stringify({ tool_calls: m.toolCalls.map(({ name, args }) => ({ name, args })) }) : m.text);
    return wrap('tool_results', m.results.map((r) => `[${r.name}${r.isError ? ' 오류' : ''}] ${r.text}`).join('\n\n'));
  };
  const rules = req.tools
    ? [
        '아래 "브라우저 동작"은 네 도구가 아니라, 네가 JSON으로 요청하면 QA 프로그램이 검증한 뒤 대신 실행하는 동작이다.',
        '다음에 할 동작을 아래 형태의 JSON 객체 하나로만 답한다. 설명, 인사, 코드펜스를 붙이지 않는다.',
        '{"tool_calls":[{"name":"동작 이름","args":{...}}]}',
        'tool_calls는 1~10개이며 순서대로 실행된다. 검증이 끝났으면 finish 동작으로 판정한다.',
        '이 연결 방식은 이미지를 볼 수 없다. 화면은 텍스트 스냅샷으로만 판단한다.',
        '', '브라우저 동작 (이름, 설명, args의 JSON 스키마):',
        ...req.tools.map((t) => JSON.stringify({ name: t.name, description: t.description, args: t.parameters })),
      ]
    : schema
      ? ['아래 JSON 스키마에 맞는 JSON 객체 하나로만 답한다. 설명, 인사, 코드펜스를 붙이지 않는다.', JSON.stringify(schema)]
      : ['텍스트로 짧게 답한다.'];
  const prompt = [
    '# 역할과 규칙', req.system, '',
    '# 출력 규칙', ...rules, '입력의 \\u0040은 골뱅이 문자를 뜻한다. 답에서도 \\u0040로 쓴다.', '',
    `# 대화 (${tag} 태그로 구분한다)`, ...req.messages.map(render), '',
    '# 지금 할 일', '위 대화의 마지막 메시지에 이어서 출력 규칙대로 답한다.', ...(correction ? [correction] : []),
  ].join('\n');
  // 여러 CLI가 "@경로"를 로컬 파일 내용으로 바꿔 넣는다. 페이지 내용으로 파일이 읽히지 않도록 골뱅이를 모두 없앤다.
  return prompt.replaceAll('@', '\\u0040');
}

/** 설치된 AI CLI를 텍스트 응답기로만 사용한다. CLI의 도구는 끄고, 브라우저 동작은 우리 실행기만 한다. */
export class LocalCliProvider implements LlmProvider {
  readonly kind = 'cli';
  readonly imageInput = false;
  readonly model: string;
  private readonly exe: string;
  private readonly cliModel: string;
  private turn = 0;

  constructor(private config: LocalCliConfig) {
    this.exe = resolveCli(config.preset, config.path);
    this.cliModel = checkCliModel(config.model?.trim() ?? '');
    this.model = `${config.preset} CLI (${this.cliModel || '기본 모델'})`;
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const schema = req.tools ? toolCallSchema(req.tools) : (req.jsonSchema?.schema ?? null);
    const usage: CliUsage = { inputTokens: 0, outputTokens: 0 };
    let correction = '';
    for (let attempt = 0; ; attempt++) {
      const text = await this.call(buildCliPrompt(req, schema, correction), usage, req.signal);
      if (!schema) return { text: unescapeAt(text), toolCalls: [], stop: 'end', usage, raw: text };
      try {
        const value = parseStructured(text, schema);
        if (!req.tools) return { text: JSON.stringify(value), toolCalls: [], stop: 'end', usage, raw: text };
        const turn = ++this.turn;
        const toolCalls = (value as { tool_calls: { name: string; args: Record<string, unknown> }[] }).tool_calls.map((c, i) => ({ id: `cli_${turn}_${i}`, ...c }));
        return { text: '', toolCalls, stop: 'tool', usage, raw: text };
      } catch (e) {
        if (!(e instanceof CliFormatError) || attempt >= (this.config.maxRetries ?? 1)) throw e;
        correction = `직전 답은 형식이 틀려 사용하지 못했다. 이유: ${e.message} JSON 객체 하나만 다시 출력하라.`;
      }
    }
  }

  private async call(prompt: string, usage: CliUsage, signal?: AbortSignal): Promise<string> {
    const dir = acquireDir(this.config.preset);
    try {
      const { args, env, input, files, reader } = CLI_CALLS[this.config.preset]({ model: this.cliModel, prompt, conf: dir.conf, customArgs: this.config.customArgs ?? [] });
      for (const f of files) {
        const file = join(dir[f.dir], f.path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, f.text, 'utf8');
      }
      const r = await runCli({
        exe: this.exe, args, cwd: dir.work, input, timeoutMs: this.config.timeoutMs ?? 180_000, onLine: (l) => reader.line(l),
        ...(env ? { env } : {}), ...(signal ? { signal } : {}),
      });
      if (r.code !== 0) {
        // CLI가 구조화된 오류를 남겼으면 그 설명을 우선한다.
        let detail = safeDetail(r.stderr);
        try {
          reader.result();
        } catch (e) {
          if (!detail) detail = (e as Error).message;
        }
        throw new LlmError(`${this.config.preset} CLI가 오류로 끝났습니다. (종료 코드 ${r.code ?? '없음'}) ${detail}`.trim());
      }
      const out = reader.result();
      usage.inputTokens += out.usage.inputTokens;
      usage.outputTokens += out.usage.outputTokens;
      return out.text;
    } finally {
      dir.release();
    }
  }
}
