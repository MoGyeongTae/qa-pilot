import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Browser, BrowserContext, Locator, Page } from 'playwright';
import { AbortedError, abortReason, raceTimeout, sleep, withAbort } from './abort.js';
import { contextOptions, guardNavigation, launchBrowser, newContext, settle } from './browser.js';
import { ErrorCollector, isHardError, type ErrorPolicy } from './errorCollector.js';
import { describeRule } from './expectedErrors.js';
import type { LlmProvider, LlmRequest, LlmResponse } from './llm/index.js';
import { textVisible } from './locator.js';
import { MASK, redactUrl, truncate } from './redact.js';
import type { StorageState } from './storageState.js';
import type { CachedAction, CaseRunResult, ErrorVerdict, ExecutionMode, ExpectedErrorRule, QaCase, StepAction, StepRecord, ViewportKind } from './types.js';
import { hostKey, isAllowedUrl } from './url.js';

/** 오류 판정 기준(failOn…)은 정하지 않으면 DEFAULT_ERROR_POLICY를 따른다. */
export interface SessionOptions extends Partial<ErrorPolicy> {
  testCase: Pick<QaCase, 'code' | 'title' | 'steps' | 'expected' | 'path'>;
  baseUrl: string;
  /** baseUrl의 호스트는 항상 포함된다. */
  allowedHosts?: string[];
  viewport?: ViewportKind;
  headless?: boolean;
  /** 여러 케이스를 돌릴 때 재사용할 브라우저. 없으면 직접 띄우고 닫는다. */
  browser?: Browser;
  /** 메모리의 로그인 상태. 있으면 storageStatePath보다 먼저 쓴다. 디스크에 쓰지 않는다. */
  storageState?: StorageState;
  /** 평문 로그인 상태 파일. 파일이 없으면 비로그인으로 실행한다. */
  storageStatePath?: string;
  /** 스크린샷을 저장할 폴더. */
  artifactsDir: string;
  timeoutMs?: number;
  slowApiMs?: number;
  /** 이 케이스의 예상 오류 규칙. 캐시와 상관없이 실행할 때마다 지금 규칙을 넘긴다. */
  expectedErrors?: readonly ExpectedErrorRule[];
  /** 저장된 키처럼 기록과 캐시에 남으면 안 되는 값. */
  secrets?: string[];
  signal?: AbortSignal;
  onStep?: (step: StepRecord) => void;
}

export type Outcome = Pick<CaseRunResult, 'status' | 'summary' | 'aiVerdict' | 'failedStep'>;
/** AI 실행과 캐시 실행이 똑같이 수행하는 동작. 요소는 호출자가 찾아서 넘긴다. */
export interface Operation { action: CachedAction; value?: string; url?: string; promptText?: string; submit?: boolean; timeoutMs?: number }

export const ACTION_TIMEOUT = 8_000;
export const START_TIMEOUT = 30_000;
const MAX_SNAPSHOT = 16_000;
/** 통과한 뒤 아직 나지 않은 필수 오류를 기다리는 시간. 응답을 기다리는 API가 있으면 뒤의 것까지 기다린다. */
const REQUIRED_WAIT = [500, 3_000] as const;

/** 브라우저 준비, 도메인 제한, 스텝 기록, 오류 수집, 최종 판정. AI 실행과 캐시 실행이 함께 쓴다. */
export abstract class CaseSession<O extends SessionOptions> {
  protected abstract readonly mode: ExecutionMode;
  /** 확정 에러로 통과를 뒤집을 때 요약 앞에 붙일 말. */
  protected abstract readonly passedBy: string;
  protected readonly steps: StepRecord[] = [];
  protected readonly usage = { inputTokens: 0, outputTokens: 0, llmCalls: 0 };
  protected readonly allowed: string[];
  protected readonly secrets = new Set<string>();
  protected dialogs: string[] = [];
  /** 마지막 스텝에서 등록 도메인 밖으로 나가려 했는지. */
  protected leftSite = false;
  protected context!: BrowserContext;
  protected page!: Page;
  private readonly startedAt = Date.now();
  private readonly nonce = randomBytes(6).toString('hex');
  private readonly controller = new AbortController();
  private readonly collector: ErrorCollector;
  /** 요청을 세기 시작했는지. 그 전에 끝난 실행은 0회가 아니라 기록 없음이다. */
  private watching = false;
  private popups: Page[] = [];
  private blockedUrls: string[] = [];
  private dialogPolicy: { accept: boolean; text?: string } = { accept: false };

  constructor(protected o: O) {
    this.allowed = [...new Set([hostKey(o.baseUrl), ...(o.allowedHosts ?? [])])];
    this.collector = new ErrorCollector({ allowedHosts: this.allowed, policy: o, ...(o.slowApiMs ? { slowApiMs: o.slowApiMs } : {}), ...(o.expectedErrors ? { expectedErrors: o.expectedErrors } : {}) });
    for (const s of o.secrets ?? []) if (s) this.secrets.add(s);
  }

  protected abstract drive(): Promise<Outcome>;
  /** 최종 판정이 정해진 뒤 결과에 덧붙일 내용. */
  protected finish(result: CaseRunResult): CaseRunResult { return result; }

  protected get signal() {
    return this.controller.signal;
  }

  async run(): Promise<CaseRunResult> {
    const { o } = this;
    const onCancel = () => this.controller.abort(new AbortedError('cancelled'));
    if (o.signal?.aborted) onCancel();
    o.signal?.addEventListener('abort', onCancel, { once: true });
    const timer = setTimeout(() => this.controller.abort(new AbortedError('timeout')), o.timeoutMs ?? 180_000);
    let browser = o.browser;
    let outcome: Outcome;
    try {
      if (this.signal.aborted) throw abortReason(this.signal);
      await mkdir(o.artifactsDir, { recursive: true });
      if (!browser) {
        const launching = launchBrowser({ headless: o.headless ?? true });
        // 실행 도중 취소되면 늦게 뜬 브라우저도 닫는다.
        launching.then(async (b) => { if (this.signal.aborted) await b.close(); }).catch(() => {});
        browser = await withAbort(launching, this.signal);
      }
      await this.open(browser);
      outcome = await this.drive();
      if (outcome.status === 'passed') await this.awaitRequired();
    } catch (e) {
      const reason = this.signal.aborted ? abortReason(this.signal) : e;
      if (reason instanceof AbortedError) outcome = { status: reason.reason, summary: reason.message };
      else outcome = { status: 'error', summary: `실행 중 오류: ${firstLine(reason)}` };
    } finally {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onCancel);
    }
    const apiCount = this.watching ? this.collector.apiCount : undefined;
    const diagnostics = (await this.collector.drain()).map((d) => this.scrubAll(d));
    await this.context?.close().catch(() => {});
    if (!o.browser) await browser?.close().catch(() => {});

    // 오류 기준은 통과를 실패로 바꿀 때만 쓴다. 취소, 시간 초과, 검증 불가, 이미 난 실패의 이유는 덮지 않는다.
    const errorVerdict = outcome.status === 'passed' ? this.errorVerdict() : null;
    if (errorVerdict) outcome = this.overturn(outcome, errorVerdict);
    const result = this.finish({ ...outcome, ...(errorVerdict ? { errorVerdict } : {}), steps: this.steps.map((s) => ({ ...this.scrubAll(s), action: this.scrubAll(s.action) })), diagnostics, durationMs: Date.now() - this.startedAt, usage: this.usage, ...(apiCount !== undefined ? { apiCount } : {}), executionMode: this.mode });
    return { ...result, summary: this.scrub(result.summary) };
  }

  /** 저장한 기록이 아니라 수집기가 받은 모든 오류로 판정한다. 기록은 한도에서 잘릴 수 있다. */
  private errorVerdict(): ErrorVerdict | null {
    const { unexpectedCount, unexpectedFailures, missingRequired } = this.collector.judge;
    if (!unexpectedCount && !missingRequired.length) return null;
    const reasons = [...new Set(unexpectedFailures.map((d) => this.scrub(truncate(`${d.kind === 'console' ? 'console.error: ' : ''}${d.message}`, 160))))];
    return { unexpected: unexpectedCount, reasons: reasons.slice(0, 3), missing: missingRequired.map((r) => this.scrub(describeRule(r))) };
  }
  private overturn(outcome: Outcome, { unexpected, reasons, missing }: ErrorVerdict): Outcome {
    const why = [
      ...(unexpected ? [`확정 에러 ${unexpected}건이 감지되어 실패로 처리했습니다. (${reasons.join(' / ')})`] : []),
      ...(missing.length ? [`${unexpected ? '' : '꼭 나야 하는 오류가 나지 않아 실패로 처리했습니다. '}필수 예상 오류 미발생: ${missing.join(', ')}.`] : []),
    ];
    return { ...outcome, status: 'failed', summary: `${this.passedBy} ${why.join(' ')} ${this.mode === 'ai' ? 'AI ' : ''}요약: ${outcome.summary}` };
  }
  /** 마지막 검증이 끝난 직후에는 필수 오류의 응답이나 그 뒤의 콘솔 문구가 아직 오지 않았을 수 있다. */
  private async awaitRequired(): Promise<void> {
    const at = Date.now();
    const waited = (ms: number) => Date.now() - at >= ms;
    while (this.collector.judge.missingRequired.length && (!waited(REQUIRED_WAIT[0]) || (this.collector.apiPending && !waited(REQUIRED_WAIT[1])))) await sleep(100, this.signal);
  }

  private async open(browser: Browser): Promise<void> {
    const { o } = this;
    const creating = newContext(browser, contextOptions(o.viewport ?? 'pc', o.storageState ?? o.storageStatePath));
    // 만드는 도중 취소되면 늦게 생긴 컨텍스트도 닫는다. 브라우저를 함께 쓰면 다른 곳에서 닫히지 않는다.
    creating.then((c) => { if (this.signal.aborted) return c.close(); }).catch(() => {});
    this.context = await withAbort(creating, this.signal);
    this.signal.addEventListener('abort', () => void this.context.close().catch(() => {}), { once: true });
    this.context.setDefaultTimeout(ACTION_TIMEOUT);
    await guardNavigation(this.context, this.allowed, (url) => this.blockedUrls.push(url));
    this.collector.attach(this.context);
    this.watching = true;
    this.context.on('page', (p) => {
      this.preparePage(p);
      if (this.page) this.popups.push(p);
    });
    this.page = await withAbort(this.context.newPage(), this.signal);
    this.popups = [];
  }

  private preparePage(page: Page): void {
    page.on('dialog', (d) => {
      const { accept, text } = this.dialogPolicy;
      this.dialogs.push(`${d.type()} "${truncate(d.message(), 200)}" → ${accept ? '확인' : '취소'}`);
      void (accept ? d.accept(text) : d.dismiss()).catch(() => {});
    });
    // 파일 선택 창이 사용자 화면에 뜨지 않게 한다. 파일 업로드는 지원하지 않는다.
    page.on('filechooser', () => {});
  }

  /** 기록하면 안 되는 값을 가린다. 주소와 JSON 안에서 바뀐 표기도 함께 찾는다. */
  protected scrub(text: string): string {
    let out = text;
    for (const s of this.secrets) for (const form of new Set([s, encodeURIComponent(s), JSON.stringify(s).slice(1, -1)])) out = out.split(form).join(MASK);
    return out;
  }
  private scrubAll<T extends object>(value: T): T {
    if (!this.secrets.size) return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, typeof v === 'string' && !['kind', 'type', 'status', 'source', 'screenshot', 'exempt'].includes(k) ? this.scrub(v) : v])) as T;
  }

  protected async operate(op: Operation, target: Locator | null): Promise<void> {
    const { page } = this;
    const value = op.value ?? '';
    switch (op.action) {
      case 'goto':
        await page.goto(op.url!, { waitUntil: 'domcontentloaded', timeout: op.timeoutMs ?? 20_000 });
        break;
      case 'click':
        await target!.click();
        break;
      case 'fill':
        await target!.fill(value);
        if (op.submit) await target!.press('Enter');
        break;
      case 'select':
        await target!.selectOption({ label: value }, { timeout: 2000 }).catch(() => target!.selectOption(value, { timeout: 2000 }));
        break;
      case 'press':
        await (target ? target.press(value) : page.keyboard.press(value));
        break;
      case 'reload':
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 20_000 });
        break;
      case 'go_back':
        await page.goBack({ waitUntil: 'domcontentloaded' });
        break;
      case 'scroll':
        await page.evaluate((dir) => window.scrollBy(0, (dir === 'down' ? 0.8 : -0.8) * innerHeight), value);
        break;
      case 'wait':
        await sleep(Math.min(5, Math.max(0.1, Number(value) || 1)) * 1000, this.signal);
        break;
      case 'set_dialog':
        this.dialogPolicy = { accept: value === 'accept', ...(op.promptText !== undefined ? { text: op.promptText } : {}) };
        break;
      default:
        throw new Error(`실행할 수 없는 동작입니다: ${op.action}`);
    }
  }

  /** 끝까지 가도 통과를 실패로 바꿀 오류가 이미 났는지. hard는 5xx나 미처리 예외, soft는 4xx나 console.error다. */
  protected get failingError(): 'hard' | 'soft' | null {
    const { unexpectedCount, unexpectedFailures } = this.collector.judge;
    return !unexpectedCount ? null : unexpectedFailures.some(isHardError) ? 'hard' : 'soft';
  }
  /** 이 스텝부터 시작한 등록 사이트 API 요청이 예상과 달리 실패했는지. */
  protected apiFailedSince(stepIndex: number): boolean {
    return this.collector.failedApiSteps.some((s) => s >= stepIndex);
  }

  // ── AI에 보내는 것 ──
  protected async ask(provider: LlmProvider, request: Omit<LlmRequest, 'signal'>): Promise<LlmResponse> {
    this.usage.llmCalls++;
    const res = await withAbort(provider.complete({ ...request, signal: this.signal }), this.signal);
    this.usage.inputTokens += res.usage.inputTokens;
    this.usage.outputTokens += res.usage.outputTokens;
    return res;
  }

  /** 페이지에서 온 내용은 실행마다 바뀌는 태그로 감싸 지시와 구분한다. */
  protected asPageData(text: string): string {
    const tag = `page_data_${this.nonce}`;
    return `<${tag}>\n${this.scrub(text).split(tag).join('page_data')}\n</${tag}>`;
  }

  /** 비밀번호 칸에 들어 있는 값을 가림 목록에 넣는다. iframe 안까지 본다. */
  protected async collectPasswords(): Promise<void> {
    const read = Promise.all(this.page.frames().map((f) => f.locator('input[type=password]').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value)).catch(() => [] as string[])));
    // 열리지 않는 iframe 때문에 실행이 멈추지 않게 한다.
    const values = await raceTimeout(read, 3000, [] as string[][], this.signal);
    for (const v of values.flat()) if (v) this.secrets.add(v);
  }

  protected async observe(cutNote = ''): Promise<string> {
    let snapshot = await withAbort(
      this.page.ariaSnapshot({ mode: 'ai', timeout: ACTION_TIMEOUT }).catch((e: unknown) => `(스냅샷을 만들지 못했습니다: ${firstLine(e)})`),
      this.signal,
    );
    await this.collectPasswords();
    snapshot = this.scrub(snapshot);
    if (snapshot.length > MAX_SNAPSHOT) snapshot = `${snapshot.slice(0, MAX_SNAPSHOT)}\n… (이하 생략${cutNote})`;
    const dialogs = this.dialogs.splice(0);
    return this.asPageData([`URL: ${redactUrl(this.page.url())}`, `제목: ${await this.page.title().catch(() => '')}`, ...dialogs.map((d) => `대화상자: ${d}`), '', snapshot].join('\n'));
  }

  /** 응답을 기다리는 API가 있을 때만 끝나기를 기다린다. 기다렸으면 true. */
  protected async waitForApi(timeoutMs: number): Promise<boolean> {
    if (!this.collector.apiPending) return false;
    const end = Date.now() + timeoutMs;
    // 응답을 화면에 그리거나 이어서 다음 요청을 보낼 틈을 준다.
    do await sleep(100, this.signal); while (this.collector.apiPending && Date.now() < end);
    await sleep(100, this.signal);
    return true;
  }

  /** 조건이 참이 될 때까지 기다린다. 끝까지 거짓이면 message로 실패한다. */
  protected async expect(check: () => Promise<boolean> | boolean, timeoutMs: number, message: () => string): Promise<void> {
    for (const end = Date.now() + timeoutMs; ; await sleep(100, this.signal)) {
      if (await check()) return;
      if (Date.now() >= end) throw new Error(message());
    }
  }
  protected expectText(text: string, visible: boolean, timeoutMs: number): Promise<void> {
    return this.expect(async () => (await textVisible(this.page, text)) === visible, timeoutMs,
      () => (visible ? `문구가 화면에 보이지 않습니다: "${truncate(text, 120)}"` : `사라져야 할 문구가 아직 보입니다: "${truncate(text, 120)}"`));
  }

  /** 동작 실행 → 화면 안정화 → 도메인 확인 → 스크린샷 → 스텝 기록. */
  protected async record(source: StepRecord['source'], title: string, action: StepAction, fn: () => Promise<void>, shouldSettle = true): Promise<StepRecord> {
    const index = this.steps.length + 1;
    this.collector.stepIndex = index;
    this.leftSite = false;
    const at = Date.now();
    let error: string | undefined;
    try {
      await withAbort(fn(), this.signal);
    } catch (e) {
      if (this.signal.aborted) throw abortReason(this.signal);
      error = firstLine(e);
    }
    if (shouldSettle) {
      // 클릭 직후에는 이동·새 창 이벤트가 아직 도착하지 않았을 수 있다. 바로 settle하면 이전 상태를 보고 통과해 버린다.
      await sleep(150, this.signal);
      await withAbort(settle(this.page, 2000), this.signal);
      const outside = await withAbort(this.confine(), this.signal);
      if (outside) {
        this.leftSite = true;
        error ??= outside;
      }
    }
    const durationMs = Date.now() - at;
    const file = `step-${String(index).padStart(2, '0')}.jpg`;
    const shot = await withAbort(
      this.page.screenshot({ path: join(this.o.artifactsDir, file), type: 'jpeg', quality: 70, timeout: 5000 }).then(() => true, () => false),
      this.signal,
    );
    const step: StepRecord = {
      index, title: this.scrub(title), action: this.scrubAll(action), source, status: error ? 'error' : 'ok',
      ...(error ? { error: this.scrub(error) } : {}),
      url: this.scrub(redactUrl(this.page.url())), durationMs,
      ...(shot ? { screenshot: file } : {}),
    };
    this.steps.push(step);
    this.o.onStep?.(step);
    return step;
  }

  /** 새 창을 따라가고, 등록 도메인 밖으로 나갔으면 되돌린다. 밖의 화면은 AI에게 보여주지 않는다. */
  private async confine(): Promise<string | undefined> {
    let message: string | undefined;
    for (const popup of this.popups.splice(0)) {
      if (popup.isClosed()) continue;
      await settle(popup, 2000);
      if (isAllowedUrl(popup.url(), this.allowed)) this.page = popup;
      else {
        await popup.close().catch(() => {});
        message = '등록된 사이트 밖의 새 창이 열려 닫았습니다.';
      }
    }
    if (this.page.isClosed()) {
      const alive = this.context.pages().filter((p) => !p.isClosed());
      this.page = alive[alive.length - 1] ?? (await this.context.newPage());
      this.popups = [];
    }
    const url = this.page.url();
    if (!isAllowedUrl(url, this.allowed) && url !== 'about:blank') {
      await this.page.goto(this.o.baseUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
      message = '등록된 사이트 밖으로 이동되어 시작 주소로 되돌렸습니다.';
    }
    if (this.blockedUrls.length) {
      const hosts = [...new Set(this.blockedUrls.splice(0).map((u) => { try { return new URL(u).host || u.split(':')[0]; } catch { return '알 수 없음'; } }))];
      message ??= `등록된 사이트 밖(${hosts.join(', ')})으로의 이동을 차단했습니다.`;
    }
    return message;
  }
}

export function firstLine(e: unknown): string {
  // eslint-disable-next-line no-control-regex
  return truncate((e instanceof Error ? e.message : String(e)).replace(/\u001b\[[\d;]*m/g, '').split('\n')[0]!, 400);
}
