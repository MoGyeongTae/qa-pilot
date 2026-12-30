import type { Locator, Page } from 'playwright';
import { hasSecret } from './authHeaders.js';
import { CACHE_VERSION, isAssertion, isMutation, matchesUrl, specHash, toRelativePath } from './cache.js';
import { captureLocator } from './locator.js';
import { hasSecretQuery, redactText } from './redact.js';
import type { CachedAction, CachedLocator, CachedStep, CaseCache, QaCase } from './types.js';

const MAX_VALUE = 5000;
const SECRET_FOUND = '비밀번호나 키처럼 저장하면 안 되는 값이 스텝에 들어 있습니다.';

const compact = (s: string) => s.replace(/\s+/g, '').toLowerCase();
const squeeze = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

interface Screen { url: string; text: string; lines: string[]; aria: string; attrs: string[] }

/** 화면을 읽지 못하면 null. 이때는 늘 참인 검증을 가려낼 수 없다. */
async function readScreen(page: Page): Promise<Screen | null> {
  try {
    const frames = await Promise.all(page.frames().map((f) => f.evaluate(() => ({
      text: document.body?.innerText ?? '',
      attrs: [...document.querySelectorAll('[placeholder],[data-testid],[aria-label]')].flatMap((e) => ['placeholder', 'data-testid', 'aria-label'].map((a) => e.getAttribute(a)?.trim() ?? '')).filter(Boolean),
    })).catch((e: unknown) => { if (f === page.mainFrame()) throw e; return { text: '', attrs: [] }; })));
    const text = frames.map((f) => f.text).join('\n');
    return {
      url: page.url(), text: compact(text), lines: text.split(/[\n\t]/).map(squeeze).filter(Boolean), attrs: frames.flatMap((f) => f.attrs),
      aria: (await page.ariaSnapshot({ mode: 'ai', timeout: 5000 })).replaceAll("''", "'"),
    };
  } catch {
    return null;
  }
}

/** AI 실행 중 성공한 조작과 코드로 확인한 검증을 모아 캐시를 만든다. */
export class StepCompiler {
  private readonly steps: CachedStep[] = [];
  private reason: string | null = null;
  private acted = false;
  /** 실패한 것까지 포함해 화면을 바꾸려 한 적이 있는지. */
  private tried = false;
  /** 조작의 결과로 볼 수 있는 근거의 수. */
  private meaningful = 0;
  /** 첫 화면만 확인하는 케이스에서 셀 수 있는 근거의 수. 시작 주소와 같은 주소는 열기만 해도 참이라 세지 않는다. */
  private onFirstScreen = 0;
  private startUrl = '';
  /** AI가 적은 그대로의 의도. 스텝에는 가리고 줄인 것을 저장한다. */
  private readonly rawIntents: string[] = [];
  private readonly first: Screen[] = [];
  /** 스텝을 pos개 실행한 뒤의 화면 문구. */
  private readonly seen: { pos: number; lines: string[] }[] = [];

  constructor(private baseUrl: string, private testCase: Pick<QaCase, 'title' | 'steps' | 'expected' | 'path'>, private secrets: ReadonlySet<string>) {}

  get active(): boolean {
    return this.reason === null;
  }
  /** 이 실행은 캐시하지 않는다. 첫 이유만 남긴다. */
  refuse(reason: string): void {
    this.reason ??= reason;
  }

  /** 시작 페이지 진입. */
  async start(url: string, page: Page): Promise<void> {
    this.startUrl = url;
    this.addPath('goto', '시작 페이지 진입', url);
    await this.readFirst(page);
    await this.look(page);
  }

  /** AI가 동작을 요청하면 결과와 상관없이 부른다. */
  attempt(action: CachedAction): void {
    if (isMutation(action)) this.tried = true;
  }

  /** 조작 직전에 부른다. 조작 뒤에는 요소가 사라질 수 있다. */
  async before(action: CachedAction, page: Page, target: Locator | null, marker = ''): Promise<CachedLocator | null> {
    if (!this.active) return null;
    if (isMutation(action) && !this.acted) {
      await this.readFirst(page); // 늦게 그려진 첫 화면까지 포함한다
      this.acted = true;
    }
    if (!target) return null;
    const locator = await captureLocator(page, target, marker).catch(() => null);
    if (!locator && !isAssertion(action) && action !== 'press') this.refuse('조작한 요소를 다시 찾을 수 있는 방법이 없습니다.');
    return locator;
  }

  add(step: CachedStep): void {
    if (this.active) this.steps.push(step);
  }
  /** 저장할 스텝의 의도를 가리거나 줄이기 전에 알린다. 비밀 값이 있으면 가려서 저장하지 않고 캐시를 거부한다. */
  noteIntent(raw: string): void {
    this.rawIntents.push(raw);
  }
  addPath(action: 'goto' | 'assert_url', intent: string, url: string): void {
    const path = toRelativePath(url, this.baseUrl);
    if (!path) return this.refuse('등록된 주소와 다른 도메인으로 이동한 실행은 캐시하지 않습니다.');
    this.add({ action, intent, ...path });
  }

  /** 스텝이 끝난 화면을 기억한다. 사라짐을 검증할 때 전에 보였다는 근거가 된다. */
  async look(page: Page): Promise<void> {
    if (!this.active) return;
    const screen = await readScreen(page);
    if (screen) this.seen.push({ pos: this.steps.length, lines: screen.lines });
  }

  private async readFirst(page: Page): Promise<void> {
    const screen = await readScreen(page);
    if (screen) this.first.push(screen);
    else this.refuse('첫 화면을 읽지 못해 검증이 의미 있는지 확인할 수 없습니다.');
  }

  // 아래 세 가지는 호출자가 현재 페이지에서 참인 것을 확인한 뒤에만 부른다.
  assertVisibleText(intent: string, text: string): void {
    if (this.acted && !this.first.some((s) => s.text.includes(compact(text)))) this.meaningful++;
    this.onFirstScreen++;
    this.add({ action: 'assert_text_visible', intent, value: text });
  }
  /** 전에 보인 적이 없는 문구면 false. 없던 것이 없다는 검증은 의미가 없다. */
  assertHiddenText(intent: string, text: string): boolean {
    const at = this.seen.findLast((s) => s.lines.some((l) => l.includes(squeeze(text))));
    if (!at) return false;
    // 재실행에서도 먼저 보였다가 사라지는지 확인한다.
    this.steps.splice(at.pos, 0, { action: 'assert_text_visible', intent: `사라지기 전 '${text}' 문구 확인`, value: text });
    for (const s of this.seen) if (s.pos > at.pos) s.pos++;
    this.add({ action: 'assert_text_hidden', intent, value: text });
    if (this.acted) this.meaningful++;
    this.onFirstScreen++;
    return true;
  }
  assertUrl(intent: string, url: string): void {
    if (this.acted && !this.first.some((s) => matchesUrl(s.url, url))) this.meaningful++;
    if (!matchesUrl(this.startUrl, url)) this.onFirstScreen++;
    this.addPath('assert_url', intent, url);
  }
  assertVisible(intent: string, l: CachedLocator): void {
    const known = this.first.some((s) => {
      if (l.by === 'role') return s.aria.includes(l.name ? `${l.value} ${JSON.stringify(l.name)}` : `- ${l.value}`);
      return l.by === 'css' || s.attrs.includes(l.value) || s.text.includes(compact(l.value));
    });
    if (this.acted && !known) this.meaningful++;
    this.onFirstScreen++;
    this.add({ action: 'assert_visible', intent, locator: l });
  }

  /** firstScreenOnly는 케이스가 첫 화면 확인만 요구한다는 AI의 선언이다. 실제로 조작이 없었을 때만 받아들인다. */
  build(firstScreenOnly: boolean): { cache: CaseCache } | { reason: string } {
    if (this.reason === null) {
      const problem = storeProblem(this.steps, this.secrets) ?? (this.rawIntents.some((s) => hasSecret(s, this.secrets)) ? SECRET_FOUND : null);
      if (problem) this.refuse(problem);
      else if (!this.steps.some((s) => isAssertion(s.action))) this.refuse('코드로 확인한 검증이 없습니다.');
      else if (!this.meaningful) {
        const always = '첫 화면부터 이미 참인 검증뿐입니다.';
        if (this.tried) this.refuse(firstScreenOnly ? `${always} AI가 첫 화면만 확인하는 케이스라고 했지만 조작이 있어 인정하지 않았습니다.` : always);
        else if (!firstScreenOnly) this.refuse(`${always} 조작 없이 통과했지만 AI가 첫 화면만 확인하는 케이스라고 밝히지 않았습니다.`);
        else if (!this.onFirstScreen) this.refuse('시작 주소를 열면 늘 참인 주소 검증뿐입니다.');
      }
    }
    return this.reason === null ? { cache: { version: CACHE_VERSION, specHash: specHash(this.testCase), steps: this.steps } } : { reason: this.reason };
  }
}

/** 저장할 값에 든 모든 문자열. 스텝에 필드가 늘어도 빠지지 않게 이름을 적지 않고 모두 모은다. 정해진 낱말만 들어가는 action, by, relativeTo는 뺀다. */
function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) => (['action', 'by', 'relativeTo'].includes(k) ? [] : stringsIn(v)));
}
/** 스텝에 저장하면 안 되는 값이 있으면 그 이유. */
export function storeProblem(steps: readonly CachedStep[], secrets: ReadonlySet<string>): string | null {
  const strings = stringsIn(steps);
  if (strings.some((s) => redactText(s) !== s || hasSecret(s, secrets))) return SECRET_FOUND;
  if (steps.some((s) => s.relativePath && hasSecretQuery(s.relativePath))) return '주소에 토큰처럼 보이는 값이 있습니다.';
  return strings.some((s) => s.length > MAX_VALUE) ? '입력값이 너무 깁니다.' : null;
}
