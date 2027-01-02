import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Browser, BrowserContext, Locator, Page } from 'playwright';
import { AbortedError, abortReason, raceTimeout, sleep, withAbort } from './abort.js';
import { HeaderGate, headerSecrets, replaceSecrets, type ExtraHeaders } from './authHeaders.js';
import { judgeChaos, MAX_CHAOS_ITEMS, parseChaosConfig, type ChaosConfig, type ChaosFinding, type ChaosReport, type ResolvedChaos } from './chaos.js';
import { ChaosAttack } from './chaosAttack.js';
import { SCREEN_MESSAGES, screenState, watchButtons, watchScreen } from './chaosProbe.js';
import { contextOptions, guardNavigation, launchBrowser, newContext, settle } from './browser.js';
import { ErrorCollector, isHardError, type ErrorPolicy } from './errorCollector.js';
import { describeRule } from './expectedErrors.js';
import type { LlmProvider, LlmRequest, LlmResponse } from './llm/index.js';
import { textVisible } from './locator.js';
import { MASK, redactUrl, truncate } from './redact.js';
import type { StorageState } from './storageState.js';
import type { CachedAction, CaseRunResult, Diagnostic, ErrorVerdict, ExecutionMode, ExpectedErrorRule, QaCase, StepAction, StepRecord, ViewportKind } from './types.js';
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
  /** 등록한 사이트의 요청에만 붙일 인증 헤더. 있으면 browser를 쓰지 않고 이 케이스만 쓰는 브라우저를 따로 띄운다. */
  extraHeaders?: ExtraHeaders;
  /** 직접 띄우는 브라우저의 동작 사이에 두는 시간(ms) */
  slowMo?: number;
  /** 스크린샷을 저장할 폴더. */
  artifactsDir: string;
  timeoutMs?: number;
  slowApiMs?: number;
  /** 이 케이스의 예상 오류 규칙. 캐시와 상관없이 실행할 때마다 지금 규칙을 넘긴다. */
  expectedErrors?: readonly ExpectedErrorRule[];
  /** 저장된 키처럼 기록과 캐시에 남으면 안 되는 값. */
  secrets?: string[];
  signal?: AbortSignal;
  /** 엣지케이스 공격. 운영 환경이 아니라고 production: false로 밝힌 경우에만 실행한다. 오류 기준과 예상 오류 규칙은 쓰지 않는다. */
  chaos?: ChaosConfig;
  production?: boolean;
  onStep?: (step: StepRecord) => void;
}

/** AI에 비밀 값 대신 보내는 표시 */
const HIDDEN = /\[가려진 값 (\d+)\]/g;
export type Outcome = Pick<CaseRunResult, 'status' | 'summary' | 'aiVerdict' | 'failedStep'>;
/** AI 실행과 캐시 실행이 똑같이 수행하는 동작. 요소는 호출자가 찾아서 넘긴다. */
export interface Operation { action: CachedAction; value?: string; url?: string; promptText?: string; submit?: boolean; timeoutMs?: number }

export const ACTION_TIMEOUT = 8_000;
export const START_TIMEOUT = 30_000;
const MAX_SNAPSHOT = 16_000;
/** 공격 뒤의 화면 검사와 대조 확인에 쓰도록 전체 제한 시간에 더하는 시간 */
const CHAOS_CHECK = 60_000;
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
  private startedAt = Date.now();
  private readonly nonce = randomBytes(6).toString('hex');
  private readonly controller = new AbortController();
  private readonly collector: ErrorCollector;
  /** 요청을 세기 시작했는지. 그 전에 끝난 실행은 0회가 아니라 기록 없음이다. */
  private watching = false;
  private popups: Page[] = [];
  private blockedUrls: string[] = [];
  private gate: HeaderGate | undefined;
  /** 인증 헤더에서 나온 비밀 값. secrets에도 들어 있다. */
  private readonly headerSecrets: string[];
  protected readonly attack: ChaosAttack | undefined;
  protected readonly chaos: ResolvedChaos | undefined;
  /** 공격하는 동안 난 예외와 5xx. 처음 공격한 시각은 나중에 정해질 수 있어 시각을 함께 적는다. */
  private readonly strikes: (ChaosFinding & { at: number })[] = [];
  private dialogPolicy: { accept: boolean; text?: string } = { accept: false };

  constructor(protected o: O) {
    this.allowed = [...new Set([hostKey(o.baseUrl), ...(o.allowedHosts ?? [])])];
    if (o.chaos) {
      this.chaos = parseChaosConfig(o.chaos);
      this.attack = new ChaosAttack({ config: this.chaos, baseUrl: o.baseUrl, allowedHosts: this.allowed, stepIndex: () => this.collector.stepIndex, signal: this.signal, scrub: (s) => this.scrub(s) });
    }
    const { attack } = this;
    this.collector = new ErrorCollector({ ...(attack ? { chaos: { injected: (r) => attack.injected(r), heldFor: (r) => attack.heldFor(r) }, onEntry: (d) => this.noteStrike(d) } : {}), allowedHosts: this.allowed, policy: o, ...(o.slowApiMs ? { slowApiMs: o.slowApiMs } : {}), ...(o.expectedErrors && !attack ? { expectedErrors: o.expectedErrors } : {}), ...(o.extraHeaders ? { clean: (s: string) => this.scrub(s) } : {}) });
    this.headerSecrets = headerSecrets(Object.values(o.extraHeaders?.headers ?? {}));
    for (const s of this.headerSecrets) this.secrets.add(s);
    for (const s of o.secrets ?? []) if (s) this.secrets.add(s);
  }

  protected abstract drive(): Promise<Outcome>;
  /** 실행할 수 있는 스텝의 최대 수 */
  protected abstract readonly stepLimit: number;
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
    const timer = setTimeout(() => this.controller.abort(new AbortedError('timeout')), (o.timeoutMs ?? 180_000) + this.extraTime);
    // 헤더를 붙이는 처리와 공격은 브라우저 전체에 걸리므로 다른 케이스와 브라우저를 함께 쓰지 않는다.
    const shared = o.extraHeaders || o.chaos ? undefined : o.browser;
    let browser = shared;
    let outcome: Outcome;
    let applied = 0;
    let checked: Awaited<ReturnType<typeof this.examine>> | undefined;
    try {
      if (this.signal.aborted) throw abortReason(this.signal);
      await mkdir(o.artifactsDir, { recursive: true });
      if (!browser) {
        const launching = launchBrowser({ headless: o.headless ?? true, ...(o.slowMo ? { slowMo: o.slowMo } : {}) });
        // 실행 도중 취소되면 늦게 뜬 브라우저도 닫는다.
        launching.then(async (b) => { if (this.signal.aborted) await b.close(); }).catch(() => {});
        browser = await withAbort(launching, this.signal);
        // 브라우저를 함께 쓰는 실행과 소요 시간을 비교할 수 있게, 따로 띄우는 데 든 시간은 빼고 잰다.
        if (o.browser || o.extraHeaders || o.chaos) this.startedAt = Date.now();
      }
      await this.open(browser);
      outcome = await this.drive();
      applied = this.attack?.applied ?? 0;
      if (this.attack) {
        if ((applied || this.attack.strayed) && !this.signal.aborted) checked = await this.examine();
      } else if (outcome.status === 'passed') await this.awaitRequired();
    } catch (e) {
      const reason = this.signal.aborted ? abortReason(this.signal) : e;
      if (reason instanceof AbortedError) outcome = { status: reason.reason, summary: reason.message };
      else outcome = { status: 'error', summary: `실행 중 오류: ${this.lineOf(reason)}` };
    } finally {
      clearTimeout(timer);
      this.attack?.stop();
      o.signal?.removeEventListener('abort', onCancel);
    }
    const apiCount = this.watching ? this.collector.apiCount : undefined;
    const diagnostics = (await this.collector.drain()).map((d) => this.scrubAll(d));
    await this.context?.close().catch(() => {});
    if (!shared) await browser?.close().catch(() => {});

    // 오류 기준은 통과를 실패로 바꿀 때만 쓴다. 취소, 시간 초과, 검증 불가, 이미 난 실패의 이유는 덮지 않는다.
    const errorVerdict = outcome.status === 'passed' && !this.attack ? this.errorVerdict() : null;
    if (errorVerdict) outcome = this.overturn(outcome, errorVerdict);
    const chaos = this.chaosReport(outcome, applied || (this.attack?.applied ?? 0), checked);
    if (chaos) outcome = chaos.outcome;
    const result = this.finish({ ...outcome, ...(chaos ? { chaos: chaos.report, chaosConfig: this.chaos! } : {}), ...(errorVerdict ? { errorVerdict } : {}), steps: this.steps.map((s) => ({ ...this.scrubAll(s), action: this.scrubAll(s.action) })), diagnostics, durationMs: Date.now() - this.startedAt, usage: this.usage, ...(apiCount !== undefined ? { apiCount } : {}), executionMode: this.mode });
    return { ...result, summary: this.scrub(result.summary) };
  }

  // ── 엣지케이스 공격 ──
  /** 늦춘 응답을 기다리는 만큼 늘린 한도. 이어진 API 세 건까지 기다린다. */
  protected get patience(): number { return ACTION_TIMEOUT + this.delayMs * 3; }
  protected get delayMs(): number { return this.attack?.delayMs ?? 0; }
  /** 스텝마다 화면 안정화가 늦어지는 만큼과, 마지막에 실패하는 스텝이 더 기다리는 만큼 */
  private get extraTime(): number {
    const { chaos } = this;
    if (!chaos) return 0;
    return CHAOS_CHECK + this.delayMs * (this.stepLimit + 3) + (chaos.mode === 'double_click' ? chaos.windowMs * this.stepLimit : 0);
  }

  private noteStrike(d: Diagnostic): void {
    if (!d.firstParty || d.exempt || this.strikes.length >= 1000) return;
    const kind = d.kind === 'pageerror' ? 'pageerror' : d.kind === 'http' && d.status! >= 500 && this.chaos?.mode !== 'api_error' ? 'http_5xx' : null;
    if (kind) this.strikes.push({ kind, at: Date.now(), stepIndex: d.stepIndex, message: truncate(d.message, 300) });
  }

  /** 공격 뒤의 화면을 지켜보고, 문제가 있으면 공격 없이 다시 열어 원래 그런 화면인지 확인한다. */
  private async examine() {
    const attack = this.attack!;
    const notes: string[] = [];
    const watch = () => watchScreen({
      state: () => screenState(this.page, this.allowed, this.signal), loading: this.chaos!.mode !== 'double_click', pending: () => this.collector.apiPending,
      lastAt: () => (this.chaos!.mode === 'double_click' ? 0 : attack.lastAt), delayMs: this.delayMs, sleep: (ms) => sleep(ms, this.signal),
    });
    let seen!: Awaited<ReturnType<typeof watch>>;
    const step = await this.record('system', '공격 뒤 화면 확인', { type: 'screenshot' }, async () => { seen = await watch(); }, false);
    if (step.error) throw new Error(step.error);
    let finding: ChaosFinding | undefined;
    if (seen.problem) {
      attack.stop();
      this.collector.muted = true;
      const url = this.page.url();
      // 같은 주소로 바로 이동하면 해시만 있는 주소는 다시 열리지 않는다. 폼을 다시 보내지 않도록 새로 고침 대신 GET으로 연다.
      const opened = await withAbort(this.go(this.page, async () => { await this.page.goto('about:blank'); await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 }); }).then(() => true, () => false), this.signal);
      const again = opened ? await watch() : null;
      // 서버에 남은 상태라 다시 열어도 같은 버튼이 잠겨 있으면 끝나지 않은 것이 아니다.
      const usual = again && (again.problem ?? (seen.locked !== undefined && again.last.busy?.includes(seen.locked)));
      const message = seen.locked === undefined ? SCREEN_MESSAGES[seen.problem] : `버튼이 "${seen.locked}" 상태로 잠긴 채 풀리지 않습니다(무한 로딩).`;
      if (!opened) notes.push(`${message} 공격 없이 다시 열지 못해 결함으로 세지 않았습니다.`);
      else if (usual) notes.push(`${message} 공격 없이 다시 열어도 같아 결함으로 세지 않았습니다.`);
      else {
        finding = { kind: seen.problem, stepIndex: step.index, message };
        step.status = 'error';
        step.error = finding.message;
      }
    }
    return { finding, notes, notice: seen.notice };
  }

  private chaosReport(outcome: Outcome, applied: number, checked?: { finding?: ChaosFinding | undefined; notes: string[]; notice: boolean }): { outcome: Outcome; report: ChaosReport } | undefined {
    const { attack, chaos } = this;
    if (!attack || !chaos) return undefined;
    const since = attack.startedAt ?? Infinity;
    const findings: ChaosFinding[] = [
      ...attack.duplicates.map((d) => ({ kind: 'duplicate_mutation' as const, stepIndex: d.stepIndex, message: `${d.stepIndex}번 스텝에서 같은 변경 요청이 ${d.count}번 전송되었습니다: ${d.method} ${d.path}` })),
      ...this.strikes.filter((s) => s.at >= since).map(({ at: _at, ...f }) => f),
      ...(checked?.finding ? [checked.finding] : []),
    ];
    const last = this.steps.findLast((s) => s.status === 'error') ?? this.steps.at(-1);
    const judged = judgeChaos({ config: chaos, status: outcome.status, summary: outcome.summary, failedStep: outcome.failedStep ?? last?.index ?? 0, byAi: this.mode === 'ai', applied, pressed: attack.pressed, skipped: attack.skipped, findings });
    const clean = (s: string) => truncate(this.scrub(s), 400);
    const notes = [...(checked?.notes ?? []), ...(attack.logs.size ? [`로그나 통계 수집으로 보이는 요청이 클릭마다 나갔지만 결함으로 세지 않았습니다: ${[...attack.logs].slice(0, 5).join(', ')}. 실제 데이터를 바꾸는 요청이면 중복입니다.`] : []), ...(attack.similar ? [`같은 주소로 본문만 다른 변경 요청이 클릭마다 나간 것이 ${attack.similar}건 있습니다. 시각이나 요청마다 바뀌는 값이 들어 있으면 중복일 수 있으니 확인해 주세요.`] : [])];
    return {
      outcome: { ...outcome, status: judged.status, summary: judged.summary },
      report: {
        // 화면을 지켜보는 동안 다시 시도한 요청에 주입한 것까지 센다.
        verdict: judged.verdict, applied: applied && attack.applied, pressed: attack.pressed, findings: judged.findings.slice(0, MAX_CHAOS_ITEMS).map((f) => ({ ...f, message: clean(f.message) })), findingCount: judged.findings.length,
        clicks: attack.clicks, clickCount: attack.clickCount, duplicates: attack.duplicates, duplicateCount: attack.duplicateCount, requests: attack.requests,
        errorNoticeDetected: checked?.notice ?? false, notes: notes.map(clean),
      },
    };
  }

  /** 저장한 기록이 아니라 수집기가 받은 모든 오류로 판정한다. 기록은 한도에서 잘릴 수 있다. */
  private errorVerdict(): ErrorVerdict | null {
    const { unexpectedCount, unexpectedFailures, missingRequired } = this.collector.judge;
    if (!unexpectedCount && !missingRequired.length) return null;
    const reasons = [...new Set(unexpectedFailures.map((d) => this.scrub(this.cut(`${d.kind === 'console' ? 'console.error: ' : ''}${d.message}`, 160))))];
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
    if (o.extraHeaders) this.gate = await withAbort(HeaderGate.open(browser, o.extraHeaders), this.signal);
    const creating = newContext(browser, contextOptions(o.viewport ?? 'pc', o.storageState ?? o.storageStatePath));
    // 만드는 도중 취소되면 늦게 생긴 컨텍스트도 닫는다. 브라우저를 함께 쓰면 다른 곳에서 닫히지 않는다.
    creating.then((c) => { if (this.signal.aborted) return c.close(); }).catch(() => {});
    this.context = await withAbort(creating, this.signal);
    this.signal.addEventListener('abort', () => void this.context.close().catch(() => {}), { once: true });
    this.context.setDefaultTimeout(this.patience);
    // 나중에 등록한 처리기부터 불리므로, 먼저 등록해 헤더와 이동 제한의 판단이 끝난 뒤에 공격한다.
    await this.attack?.attach(browser, this.context);
    if (this.attack) await watchButtons(this.context);
    await this.gate?.attach(this.context);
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
      this.dialogs.push(`${d.type()} "${this.cut(d.message(), 200)}" → ${accept ? '확인' : '취소'}`);
      void (accept ? d.accept(text) : d.dismiss()).catch(() => {});
    });
    // 파일 선택 창이 사용자 화면에 뜨지 않게 한다. 파일 업로드는 지원하지 않는다.
    page.on('filechooser', () => {});
  }

  /** 기록하면 안 되는 값을 가린다. 주소와 JSON 안에서 바뀐 표기도 함께 찾는다. */
  protected scrub(text: string): string {
    return replaceSecrets(this.headerSecrets.length ? replaceSecrets(text, this.headerSecrets).replace(HIDDEN, MASK) : text, this.secrets);
  }
  /** 비밀 값을 먼저 가리고 길이를 줄인다. 먼저 자르면 값의 앞부분만 남아 찾을 수 없다. */
  protected cut(text: string, max: number): string { return truncate(this.scrub(text), max); }
  protected lineOf(e: unknown): string { return firstLine(this.scrub(e instanceof Error ? e.message : String(e))); }
  protected urlOf(url: string): string { return redactUrl(url, (s) => this.scrub(s)); }
  protected get hidesHeaders(): boolean { return this.headerSecrets.length > 0; }
  /** 앱이 시킨 이동. 외부 화면에 있다가 돌아올 때도 인증 헤더를 붙인다. */
  private go<T>(page: Page, move: () => Promise<T>): Promise<T> { return this.gate ? this.gate.drive(page, move) : move(); }

  private scrubAll<T extends object>(value: T): T {
    if (!this.secrets.size) return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, typeof v === 'string' && !['kind', 'type', 'status', 'source', 'screenshot', 'exempt'].includes(k) ? this.scrub(v) : v])) as T;
  }

  protected async operate(op: Operation, target: Locator | null): Promise<void> {
    const { page } = this;
    const value = op.value ?? '';
    switch (op.action) {
      case 'goto':
        await this.go(page, () => page.goto(op.url!, { waitUntil: 'domcontentloaded', timeout: op.timeoutMs ?? 20_000 }));
        break;
      case 'click':
        await (this.attack ? this.attack.click(target!, this.patience) : target!.click());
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
        await this.go(page, () => page.reload({ waitUntil: 'domcontentloaded', timeout: 20_000 }));
        break;
      case 'go_back':
        await this.go(page, () => page.goBack({ waitUntil: 'domcontentloaded' }));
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
    const res = await withAbort(provider.complete({ ...this.hidden(request), signal: this.signal }), this.signal);
    this.usage.inputTokens += res.usage.inputTokens;
    this.usage.outputTokens += res.usage.outputTokens;
    return res;
  }

  /**
   * 인증 헤더의 값은 케이스에 적혀 있어도 AI에 보내지 않는다. 화면과 케이스에서 같은 값이 같은 표시가 되어야 AI가 둘을 비교할 수 있으므로,
   * 구분할 수 없는 ••••••가 아니라 번호가 있는 표시로 바꾼다.
   */
  protected forAi(text: string): string {
    return this.headerSecrets.length ? replaceSecrets(text, this.headerSecrets, (i) => `[가려진 값 ${i + 1}]`) : text;
  }
  private hidden<R extends Omit<LlmRequest, 'signal'>>(request: R): R {
    if (!this.headerSecrets.length) return request;
    return {
      ...request, messages: request.messages.map((m) => (m.role === 'user' ? { ...m, text: this.forAi(m.text) } : m.role === 'tool' ? { ...m, results: m.results.map((r) => ({ ...r, text: this.forAi(r.text) })) } : m)),
    };
  }
  /** AI가 돌려준 표시를 원래 값으로 바꾼다. 화면에 넣는 동작이면 사용자가 케이스에 적은 값만 바꿔, 페이지의 지시로 값이 새지 않게 한다. */
  protected reveal(args: Record<string, unknown>, check: boolean): Record<string, unknown> {
    if (!this.headerSecrets.length) return args;
    const { title, steps, expected } = this.o.testCase;
    const written = this.forAi([title, steps, expected].join('\n'));
    const open = (s: string) => s.replace(HIDDEN, (mark, n: string) => (check || written.includes(mark) ? (this.headerSecrets[Number(n) - 1] ?? mark) : mark));
    return Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === 'string' && k !== 'intent' ? open(v) : v]));
  }

  /** 페이지에서 온 내용은 실행마다 바뀌는 태그로 감싸 지시와 구분한다. */
  protected asPageData(text: string): string {
    const tag = `page_data_${this.nonce}`;
    return `<${tag}>\n${this.scrubForAi(text).split(tag).join('page_data')}\n</${tag}>`;
  }

  protected scrubForAi(text: string): string {
    return this.headerSecrets.length ? this.forAi(text).split(HIDDEN).map((part, i) => (i % 2 ? `[가려진 값 ${part}]` : this.scrub(part))).join('') : this.scrub(text);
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
      this.page.ariaSnapshot({ mode: 'ai', timeout: ACTION_TIMEOUT }).catch((e: unknown) => `(스냅샷을 만들지 못했습니다: ${this.lineOf(e)})`),
      this.signal,
    );
    await this.collectPasswords();
    snapshot = this.scrubForAi(snapshot);
    if (snapshot.length > MAX_SNAPSHOT) snapshot = `${snapshot.slice(0, MAX_SNAPSHOT)}\n… (이하 생략${cutNote})`;
    const dialogs = this.dialogs.splice(0);
    return this.asPageData([`URL: ${redactUrl(this.page.url(), (s) => this.forAi(s))}`, `제목: ${await this.page.title().catch(() => '')}`, ...dialogs.map((d) => `대화상자: ${d}`), '', snapshot].join('\n'));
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
      () => (visible ? `문구가 화면에 보이지 않습니다: "${this.cut(text, 120)}"` : `사라져야 할 문구가 아직 보입니다: "${this.cut(text, 120)}"`));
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
      error = this.lineOf(e);
    }
    if (shouldSettle) {
      // 클릭 직후에는 이동·새 창 이벤트가 아직 도착하지 않았을 수 있다. 바로 settle하면 이전 상태를 보고 통과해 버린다.
      await sleep(150, this.signal);
      await withAbort(settle(this.page, 2000 + this.delayMs), this.signal);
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
      url: this.scrub(this.urlOf(this.page.url())), durationMs,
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
      await this.go(this.page, () => this.page.goto(this.o.baseUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 })).catch(() => {});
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
