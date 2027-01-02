import type { BrowserContext, Page, Request } from 'playwright';
import { raceTimeout } from './abort.js';
import { redactBody, redactText, redactUrl, truncate } from './redact.js';
import { matchesRule } from './expectedErrors.js';
import type { Diagnostic, ExpectedErrorRule } from './types.js';
import { isAllowedUrl } from './url.js';

export interface ErrorCollectorOptions {
  allowedHosts: readonly string[];
  slowApiMs?: number;
  maxEntries?: number;
  policy?: Partial<ErrorPolicy>;
  expectedErrors?: readonly ExpectedErrorRule[];
  /** 기록에 남기면 안 되는 값을 가린다. 길이를 줄이기 전의 글에 쓴다. 판정은 가리기 전의 글로 한다. */
  clean?: (text: string) => string;
  /** 엣지케이스 공격이 만든 오류와 지연. 사이트의 것과 구분해 기록한다. */
  chaos?: { injected(r: Request): boolean; heldFor(r: Request): number };
  /** 가린 뒤의 기록을 하나씩 알린다. 기록 한도와 상관없다. */
  onEntry?: (d: Diagnostic) => void;
}

/** 한 실행에서 남기는 진단의 최대 개수. */
export const MAX_DIAGNOSTICS = 200;

/** 기록 한도가 차도 남기는 실패 오류의 수. */
const MAX_EVIDENCE = 20;

// ── 판정 ──
/** 통과를 실패로 바꿀 오류의 기준. 어느 것이든 등록 사이트에서 난 오류만 본다. */
export interface ErrorPolicy {
  /** 5xx와 미처리 예외 */
  failOnHardErrors: boolean;
  /** 4xx */
  failOn4xx: boolean;
  /** 앱이 남긴 console.error */
  failOnConsoleError: boolean;
}
export const DEFAULT_ERROR_POLICY: ErrorPolicy = { failOnHardErrors: true, failOn4xx: true, failOnConsoleError: false };

/** 미처리 예외와 5xx */
export const isHardError = (d: Diagnostic): boolean => d.kind === 'pageerror' || (d.kind === 'http' && (d.status ?? 0) >= 500);

/** 오류를 하나씩 받아 판정한다. 실행 도중의 확인과 최종 판정이 모두 이것을 쓴다. 기록 한도와 상관없이 모든 오류를 받아야 한다. */
export class ErrorJudge {
  /** 예상하지 않은 실패 오류. keep개까지만 담고 수는 모두 센다. */
  readonly unexpectedFailures: Diagnostic[] = [];
  unexpectedCount = 0;
  private readonly policy: ErrorPolicy;
  private readonly met = new Set<ExpectedErrorRule>();

  constructor(policy: Partial<ErrorPolicy> = {}, private readonly rules: readonly ExpectedErrorRule[] = [], private readonly keep = Infinity) {
    const on = (k: keyof ErrorPolicy) => policy[k] ?? DEFAULT_ERROR_POLICY[k];
    this.policy = { failOnHardErrors: on('failOnHardErrors'), failOn4xx: on('failOn4xx'), failOnConsoleError: on('failOnConsoleError') };
  }

  /** 맞는 규칙이 있으면 d에 표시한다. 판정의 근거로 남겨 둘 오류면 true. */
  add(d: Diagnostic): boolean {
    const matched = this.rules.filter((r) => matchesRule(r, d));
    if (matched.length) {
      d.expected = true;
      if (matched.some((r) => r.required)) d.required = true;
      const first = matched.some((r) => r.required && !this.met.has(r));
      for (const r of matched) this.met.add(r);
      return first;
    }
    if (!this.fails(d)) return false;
    this.unexpectedCount++;
    if (this.unexpectedFailures.length >= this.keep) return false;
    this.unexpectedFailures.push(d);
    return true;
  }
  get missingRequired(): ExpectedErrorRule[] { return this.rules.filter((r) => r.required && !this.met.has(r)); }

  private fails(d: Diagnostic): boolean {
    if (!d.firstParty || d.exempt) return false;
    if (isHardError(d)) return this.policy.failOnHardErrors;
    if (d.kind === 'http') return this.policy.failOn4xx;
    return d.kind === 'console' && this.policy.failOnConsoleError;
  }
}

/** 오류 목록 전체를 판정한다. 받은 목록은 바꾸지 않는다. */
export function evaluateDiagnostics(diagnostics: readonly Diagnostic[], policy?: Partial<ErrorPolicy>, expectedErrors?: readonly ExpectedErrorRule[]) {
  const judge = new ErrorJudge(policy, expectedErrors);
  const marked = diagnostics.map(({ expected: _e, required: _r, ...d }) => { judge.add(d); return d as Diagnostic; });
  return { diagnostics: marked, unexpectedFailures: judge.unexpectedFailures, missingRequired: judge.missingRequired };
}

// ── 수집 ──
const isApi = (r: Request) => r.resourceType() === 'xhr' || r.resourceType() === 'fetch';
/** 페이지에 적지 않아도 브라우저가 스스로 찾는 아이콘인지. 쿼리에 같은 글자가 있거나 앱이 직접 부른 요청은 아니다. */
function isAutoRequest(r: Request): boolean {
  if (isApi(r)) return false;
  try { return new URL(r.url()).pathname.endsWith('/favicon.ico'); } catch { return false; }
}

/** AI 판단과 무관하게 브라우저 이벤트에서 확정된 오류만 모은다. */
export class ErrorCollector {
  readonly entries: Diagnostic[] = [];
  /** 현재 스텝 번호. 실행기가 갱신한다. */
  stepIndex = 0;
  /** 실패한 등록 사이트 API(xhr/fetch) 요청을 시작한 스텝 번호. 예상한 오류는 넣지 않는다. */
  readonly failedApiSteps: number[] = [];
  /** 등록 사이트로 보내기 시작한 fetch/xhr 수. 리다이렉트로 이어진 요청은 세지 않으며, 진단 개수 제한과 무관하다. */
  apiCount = 0;
  /** 켜면 그 뒤의 요청과 오류를 세지도 기록하지도 않는다. */
  muted = false;
  readonly judge: ErrorJudge;
  /** 기록 한도가 차도 지우지 않는 항목 */
  private evidence = new Set<Diagnostic>();
  private started = new Map<Request, { at: number; step: number }>();
  private pending = new Set<Promise<void>>();
  private readonly slowMs: number;
  private readonly max: number;

  constructor(private options: ErrorCollectorOptions) {
    this.slowMs = options.slowApiMs ?? 3000;
    this.max = options.maxEntries ?? MAX_DIAGNOSTICS;
    this.judge = new ErrorJudge(options.policy, options.expectedErrors, MAX_EVIDENCE);
  }

  attach(context: BrowserContext): void {
    const { clean = (s: string) => s } = this.options;
    context.pages().forEach((p) => this.attachPage(p));
    context.on('page', (p) => this.attachPage(p));
    context.on('request', (r) => {
      this.started.set(r, { at: Date.now(), step: this.stepIndex });
      if (!this.muted && isApi(r) && !r.redirectedFrom() && this.firstParty(r.url())) this.apiCount++;
    });
    context.on('response', (response) => {
      const status = response.status();
      if (status < 400) return;
      const request = response.request();
      const start = this.started.get(request);
      const failed = (url: string) => `[${status}${response.statusText() ? ' ' + response.statusText() : ''}] ${request.method()} ${url}`;
      const entry: Diagnostic = {
        kind: 'http',
        stepIndex: start?.step ?? this.stepIndex,
        message: failed(redactUrl(request.url())),
        url: redactUrl(request.url()),
        method: request.method(),
        status,
        ...(start ? { durationMs: Date.now() - start.at } : {}),
        firstParty: this.firstParty(request.url()),
        ...(this.options.chaos?.injected(request) ? { exempt: 'chaos_injected' } : isAutoRequest(request) ? { exempt: 'auto_request' } : {}),
      };
      const stored = this.add(entry, (c) => ({ message: c(failed(redactUrl(request.url(), c))), url: redactUrl(request.url(), c) }));
      if (!entry.expected && !entry.exempt) this.noteApiFailure(request, start?.step);
      if (!stored || !isApi(request)) return;
      const post = request.postData();
      if (post) entry.requestBody = redactBody(clean(post));
      this.track(response.text().then((t) => void (t && (entry.responseBody = redactBody(clean(t))))));
    });
    context.on('requestfinished', (r) => this.finish(r));
    context.on('requestfailed', (r) => {
      const start = this.started.get(r);
      this.finish(r);
      const reason = r.failure()?.errorText ?? '';
      // 페이지 이동으로 취소된 요청과 도메인 제한으로 우리가 막은 요청은 사이트 오류가 아니다.
      if (/ERR_ABORTED|BLOCKED_BY_CLIENT/.test(reason)) return;
      this.noteApiFailure(r, start?.step);
      this.add({
        kind: 'network',
        stepIndex: start?.step ?? this.stepIndex,
        message: `[요청 실패] ${r.method()} ${redactUrl(r.url())} ${reason}`,
        url: redactUrl(r.url()),
        method: r.method(),
        firstParty: this.firstParty(r.url()),
      }, (c) => ({ message: `[요청 실패] ${r.method()} ${redactUrl(r.url(), c)} ${reason}`, url: redactUrl(r.url(), c) }));
    });
  }

  /** 아직 응답이 끝나지 않은 xhr/fetch가 있는지. */
  get apiPending(): boolean {
    return [...this.started.keys()].some(isApi);
  }

  private noteApiFailure(r: Request, step = this.stepIndex): void {
    if (isApi(r) && this.firstParty(r.url())) this.failedApiSteps.push(step);
  }

  private attachPage(page: Page): void {
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = msg.text();
      // 앱이 console.error를 부르면 인자가 있다. 브라우저가 스스로 남기는 문구(리소스 실패, CORS, CSP)에는 없다.
      const byBrowser = text !== '' && msg.args().length === 0;
      if (byBrowser && text.startsWith('Failed to load resource')) return; // http, network 항목과 중복
      const loc = msg.location();
      this.add({
        kind: 'console',
        stepIndex: this.stepIndex,
        message: truncate(redactText(text), 1000),
        ...(loc.url ? { location: `${redactUrl(loc.url)}:${loc.lineNumber + 1}` } : {}),
        firstParty: !loc.url || this.firstParty(loc.url),
        ...(byBrowser ? { exempt: 'browser_message' } : {}),
      }, (c) => ({ message: truncate(redactText(c(text)), 1000), ...(loc.url ? { location: `${redactUrl(loc.url, c)}:${loc.lineNumber + 1}` } : {}) }));
    });
    page.on('pageerror', (error) => {
      const where = /\((https?:[^)]+)\)|at (https?:\S+)/.exec(error.stack ?? '');
      const location = where?.[1] ?? where?.[2];
      this.add({
        kind: 'pageerror',
        stepIndex: this.stepIndex,
        message: truncate(redactText(`Uncaught ${error.name}: ${error.message}`), 1000),
        ...(location ? { location: redactUrl(location) } : {}),
        firstParty: !location || this.firstParty(location),
      }, (c) => ({ message: truncate(redactText(c(`Uncaught ${error.name}: ${error.message}`)), 1000), ...(location ? { location: redactUrl(location, c) } : {}) }));
    });
  }

  private firstParty(url: string): boolean {
    return isAllowedUrl(url, this.options.allowedHosts);
  }

  private finish(request: Request): void {
    const start = this.started.get(request);
    if (!start) return;
    this.started.delete(request);
    this.slow(request, start, false);
  }

  private slow(request: Request, start: { at: number; step: number }, open: boolean): void {
    // 공격이 붙잡은 시간은 사이트의 지연이 아니다.
    const durationMs = Date.now() - start.at - (this.options.chaos?.heldFor(request) ?? 0);
    if (!isApi(request) || durationMs < this.slowMs) return;
    const late = (url: string) => `[지연 ${(durationMs / 1000).toFixed(1)}초${open ? ' · 아직 응답 없음' : ''}] ${request.method()} ${url}`;
    this.add({
      kind: 'slow',
      stepIndex: start.step,
      message: late(redactUrl(request.url())),
      url: redactUrl(request.url()),
      method: request.method(),
      durationMs,
      firstParty: this.firstParty(request.url()),
    }, (c) => ({ message: late(redactUrl(request.url(), c)), url: redactUrl(request.url(), c) }));
  }

  /** masked는 저장할 글을 가린 것으로 바꾼다. 가린 글로 판정하면 예상 오류 규칙과 맞는지가 달라질 수 있어 판정한 뒤에 바꾼다. */
  private add(entry: Diagnostic, masked: (clean: (text: string) => string) => Partial<Diagnostic>): boolean {
    if (this.muted) return false;
    const needed = this.judge.add(entry);
    if (this.options.clean) Object.assign(entry, masked(this.options.clean));
    this.options.onEntry?.(entry);
    if (this.entries.length >= this.max) {
      // 한도가 찼어도 실패의 원인과 필수 오류가 난 기록은 리포트에서 볼 수 있어야 한다.
      const spare = needed ? this.entries.findLastIndex((e) => !this.evidence.has(e)) : -1;
      if (spare < 0) return false;
      this.entries.splice(spare, 1);
    }
    if (needed) this.evidence.add(entry);
    this.entries.push(entry);
    return true;
  }

  private track(p: Promise<void>): void {
    const q = p.catch(() => {}).finally(() => this.pending.delete(q));
    this.pending.add(q);
  }

  /** 본문 수집을 잠깐 기다리고, 끝나지 않은 느린 요청도 기록한다. 컨텍스트를 닫기 전에 호출한다. */
  async drain(timeoutMs = 1000): Promise<Diagnostic[]> {
    for (const [request, start] of this.started) this.slow(request, start, true);
    this.started.clear();
    await raceTimeout(Promise.allSettled([...this.pending]), timeoutMs, undefined);
    return this.entries;
  }
}
