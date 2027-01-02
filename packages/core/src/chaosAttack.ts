import { createHash } from 'node:crypto';
import type { Browser, BrowserContext, CDPSession, ElementHandle, Locator, Request } from 'playwright';
import { raceTimeout, sleep } from './abort.js';
import { MAX_CHAOS_ITEMS, type ChaosClick, type ChaosDuplicate, type ChaosRequest, type ResolvedChaos } from './chaos.js';
import { RISKY } from './healer.js';
import { maskSecrets, truncate } from './redact.js';
import { isAllowedUrl, originKey } from './url.js';

export interface AttackOptions {
  config: ResolvedChaos;
  /** API 공격은 스킴, 호스트, 포트가 이 주소와 모두 같은 요청에만 한다. */
  baseUrl: string;
  /** 중복 변경 요청은 등록 사이트로 보낸 것만 본다. */
  allowedHosts: readonly string[];
  stepIndex: () => number;
  signal: AbortSignal;
  scrub: (text: string) => string;
}

const isApi = (r: Request) => r.resourceType() === 'xhr' || r.resourceType() === 'fetch';
/** 기록에는 경로만 남긴다. 쿼리는 버리고, 경로 안의 토큰처럼 보이는 값과 비밀 값은 가린다. */
function pathOf(url: string, scrub: (text: string) => string): string {
  try { return truncate(maskSecrets(scrub(new URL(url).pathname)), 200); } catch { return '(알 수 없음)'; }
}

// ── 중복 요청 ──
/** 본문의 해시는 비교에만 쓰고 기록하지 않는다. 짧은 본문은 해시로도 되찾을 수 있다. */
interface Sent { request: Request; key: string; route: string; idempotency: string | undefined; logging: boolean; step: number; start: number; end?: number; failed?: boolean }
const MUTATION = /^(POST|PUT|PATCH|DELETE)$/;
/** 조회에 쓰는 POST로 보는 경로의 끝 */
const LOOKUP = /\/(_?search|suggest|autocomplete)\/?$/i;

/**
 * 로그나 통계 수집으로 보는 경로. 마지막 구간 전체가 이 낱말일 때만이고 POST만 본다(`/api/login`, `/api/blog`, `/events`는 아니다).
 * 클릭마다 보내는 것이 정상이라 중복 결함으로 세지 않고 알리기만 한다.
 */
const LOGGING = /\/(logs?|track|tracking|analytics|telemetry|collect|beacon|metrics)\/?$/i;
export const isLogging = (method: string, path: string): boolean => method === 'POST' && LOGGING.test(path);

/** GraphQL 조회인지. 본문에 쿼리가 없고 id만 보내면 조회인지 변경인지 알 수 없어 변경으로 세지 않는다. */
export function isGraphqlRead(path: string, body: string): boolean {
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return false; }
  const list = (Array.isArray(parsed) ? parsed : [parsed]) as ({ query?: unknown; extensions?: { persistedQuery?: unknown }; operationName?: unknown } | null)[];
  return list.length > 0 && list.every((q) => {
    if (typeof q?.query === 'string') {
      const text = q.query.replace(/#[^\n]*/g, '').trim();
      return /^(\{|query\b|fragment\b)/.test(text) && !/(^|\})\s*mutation\b/.test(text);
    }
    return /graphql/i.test(path) && !!q && (q.extensions?.persistedQuery !== undefined || typeof q.operationName === 'string');
  });
}
/** multipart는 보낼 때마다 구분 문자열이 달라지므로 같은 글자로 바꿔 비교한다. */
export function bodyHash(body: Buffer | null, contentType = ''): string {
  const boundary = /^multipart\/.*boundary="?([^";]+)/i.exec(contentType)?.[1];
  return createHash('sha256').update(boundary && body ? body.toString('latin1').split(boundary).join('') : (body ?? '')).digest('hex');
}

interface ClickTimes { first: number; second: number }
type Timed = Pick<Sent, 'start' | 'end' | 'failed'>;
/** 첫 클릭과 2차 클릭이 하나씩 보낸 것으로 볼 수 있는 쌍이 있는지. 재시도와 폴링을 뺀다. */
export function causedByClicks(sent: readonly Timed[], { first, second }: ClickTimes): boolean {
  const gap = second - first;
  return sent.some((a) => sent.some((b) => {
    // 2차 클릭이 보낸 요청은 2차 클릭보다 먼저 나갈 수 없다.
    if (a === b || a.start < first - 15 || b.start < a.start || b.start < second - 15) return false;
    const between = b.start - a.start;
    const after = a.end === undefined ? -1 : b.start - a.end;
    // 먼저 보낸 것이 실패한 뒤에 나갔으면 재시도일 수 있으므로, 클릭 간격과 같을 때만 중복으로 본다.
    if (a.failed && after >= 0) return Math.abs(between - gap) <= 60;
    // 앞의 요청이 끝나기를 기다렸다가 바로 보낸 것도 중복이다. 그보다 늦으면 주기적으로 보내는 요청이다.
    return between <= gap + 250 || (a.end !== undefined && after >= -50 && after <= 150);
  }));
}

// ── 2차 클릭 ──
interface Pushed { outcome: ChaosClick['outcome']; ms?: number; at?: number }
interface Armed { first: Promise<number>; result: Promise<Pushed>; cancel(): void }
/** 요소에 첫 클릭이 들어오면 정한 시간 뒤에 같은 DOM 요소를 한 번 더 누르도록 페이지 안에 준비한다. 밖에서 누르면 왕복 시간 때문에 간격을 지킬 수 없다. */
const arm = (node: Node, interval: number): Armed => {
  const el = node as HTMLElement;
  const w = el.ownerDocument.defaultView as Window & typeof globalThis;
  let started!: (at: number) => void;
  let finish!: (p: Pushed) => void;
  const first = new Promise<number>((r) => { started = r; });
  const result = new Promise<Pushed>((r) => { finish = r; });
  let dialog = false;
  let timer = 0;
  // 확인 창이 열려 있는 동안 사람의 두 번째 클릭은 화면에 닿지 않는다.
  const names = ['alert', 'confirm', 'prompt'] as const;
  const originals = names.map((n) => w[n]);
  const own = w as unknown as Record<string, unknown>;
  const restore = () => names.forEach((n, i) => { own[n] = originals[i]; });
  const end = (p: Pushed) => { w.clearTimeout(timer); w.removeEventListener('click', onClick, true); restore(); finish(p); };
  names.forEach((n, i) => { own[n] = (...args: unknown[]) => { dialog = true; return (originals[i] as (...a: unknown[]) => unknown).apply(w, args); }; });
  const onClick = (e: MouseEvent) => {
    const path = e.composedPath();
    if (!e.isTrusted || !path.includes(el)) return;
    w.removeEventListener('click', onClick, true);
    const begin = w.performance.now();
    started(Date.now());
    const inner = path[0] as Element;
    timer = w.setTimeout(() => {
      const ms = Math.round(w.performance.now() - begin);
      if (dialog) return end({ outcome: 'dialog', ms });
      if (!el.isConnected) return end({ outcome: 'removed', ms });
      const at = inner.isConnected && path.includes(el) && (el.contains(inner) || inner.getRootNode() !== el.getRootNode()) ? inner : el;
      if (el.matches(':disabled') || el.closest('button,input,select,textarea')?.matches(':disabled') || el.closest('[inert]')) return end({ outcome: 'disabled', ms });
      const hit = (el.getRootNode() as Document | ShadowRoot).elementFromPoint(e.clientX, e.clientY);
      if (!hit || !(hit === el || el.contains(hit))) return end({ outcome: 'covered', ms });
      // 누르면 곧바로 화면이 이동할 수 있으므로 결과를 먼저 알린다.
      end({ outcome: 'clicked', ms, at: Date.now() });
      const init = { bubbles: true, cancelable: true, composed: true, view: w, clientX: e.clientX, clientY: e.clientY, detail: 2 };
      for (const [type, Event, buttons] of [['pointerdown', w.PointerEvent, 1], ['mousedown', w.MouseEvent, 1], ['pointerup', w.PointerEvent, 0], ['mouseup', w.MouseEvent, 0], ['click', w.MouseEvent, 0]] as const) at.dispatchEvent(new Event(type, { ...init, buttons }));
    }, interval);
  };
  w.addEventListener('click', onClick, true);
  return { first, result, cancel: () => end({ outcome: 'skipped' }) };
};

const TOGGLE = '누를 때마다 상태가 바뀌는 요소라 한 번만 눌렀습니다.';
/** 두 번 누르지 않을 요소면 그 이유 */
async function whyNotTwice(element: ElementHandle<Node>): Promise<string | null> {
  const { kind, name } = await element.evaluate((node) => {
    const el = node as HTMLElement;
    const control = el.closest<HTMLElement>('button,a[href],summary,input,select,textarea,label,[role="button"],[role="link"],[role="checkbox"],[role="switch"],[role="radio"],[role="tab"],[role="option"],[role^="menuitem"]') ?? el;
    const input = (control.tagName === 'LABEL' ? (control as HTMLLabelElement).control : control) as HTMLInputElement | null;
    const push = input?.tagName === 'INPUT' && /^(button|image|reset|submit)$/.test(input.type);
    const toggle = (input?.tagName === 'INPUT' && /^(checkbox|radio)$/.test(input.type)) || /^(SELECT|SUMMARY)$/.test(control.tagName)
      || /^(checkbox|switch|radio|menuitemcheckbox|menuitemradio|option)$/.test(control.getAttribute('role') ?? '') || ['aria-pressed', 'aria-expanded', 'aria-checked'].some((a) => control.hasAttribute(a));
    const field = control.isContentEditable || input?.tagName === 'TEXTAREA' || (input?.tagName === 'INPUT' && !push);
    const label = (control.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean).map((id) => el.ownerDocument.getElementById(id)?.textContent ?? '');
    const names = [control.innerText ?? '', ...label, ...['aria-label', 'title', 'alt'].map((a) => control.getAttribute(a) ?? ''), ...(push ? [input.value] : []), ...[...control.querySelectorAll('[aria-label],[title],[alt]')].flatMap((x) => ['aria-label', 'title', 'alt'].map((a) => x.getAttribute(a) ?? ''))];
    return { kind: toggle ? 'toggle' as const : field ? 'field' as const : 'push' as const, name: names.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 1000) };
  });
  if (kind === 'toggle') return TOGGLE;
  if (kind === 'field') return '입력란이라 한 번만 눌렀습니다.';
  if (/^[+\-−–＋－▲▼△▽]$/.test(name) || /수량|증가|감소|늘리기|줄이기|\b(increase|decrease|increment|decrement|quantity)\b/i.test(name)) return '수량을 바꾸는 버튼은 여러 번 누르는 것이 정상이라 한 번만 눌렀습니다.';
  // 중복 주문은 이 공격이 찾으려는 결함이므로 주문 버튼은 누른다. 실제 돈이나 데이터, 다른 사람에게 바로 영향을 주는 것만 뺀다.
  const words = name.replace(/주문하기|\b(order now|place order)\b/gi, '');
  return RISKY.some((r) => r.test(words)) ? '결제·송금·삭제·탈퇴·발송으로 보이는 버튼은 되돌리기 어려워 한 번만 눌렀습니다.' : null;
}

// ── 공격 ──
interface Hold { entry: ChaosRequest; at: number; from?: number; to?: number }
interface Paused { requestId: string; request: { url: string; method: string }; responseStatusCode?: number }

/**
 * 케이스 하나를 실행하는 동안의 공격. 이 브라우저는 다른 실행과 함께 쓰지 않는다.
 *
 * - 오류는 `route.fulfill`로 바로 돌려주므로 서버에 닿지 않는다. 인증 헤더와 이동 제한 처리기보다 먼저 등록해 그 둘이 끝난 뒤에 불린다.
 * - 지연은 서버가 처리를 마친 응답을 브라우저 수준의 CDP Fetch에서 붙잡는다. 요청을 붙잡으면 그사이 화면을 떠났을 때
 *   변경 요청이 서버에 가지 않아 없던 결함을 만든다. 요청은 건드리지 않으므로 헤더를 붙이는 처리와도 겹치지 않는다.
 * - 둘 다 처음 보낸 주소로만 대상을 정한다. 리다이렉트로 이어진 단계에는 다시 하지 않는다.
 */
export class ChaosAttack {
  applied = 0;
  /** 처음 공격한 시각. 그 전에 난 오류는 공격과 관계없다. */
  startedAt: number | undefined;
  /** 마지막으로 주입한 시각 */
  lastAt = 0;
  readonly clicks: ChaosClick[] = [];
  clickCount = 0;
  skipped = 0;
  /** 공격으로 센 것 중 실제로 두 번 누른 수 */
  pressed = 0;
  /** 화면만 옮겨 공격으로 세지 않았지만 두 번 누르기는 했는지 */
  strayed = false;
  readonly duplicates: ChaosDuplicate[] = [];
  duplicateCount = 0;
  /** 본문이 조금 다른 같은 주소의 변경 요청이 두 클릭에서 하나씩 나간 수 */
  similar = 0;
  /** 클릭마다 나간 로그 수집 요청의 이름 */
  readonly logs = new Set<string>();
  private on = true;
  private firstUsed = false;
  private cdp: CDPSession | undefined;
  private readonly target: string;
  private readonly holds = new Map<Request, Hold>();
  private readonly faults = new WeakSet<Request>();
  private readonly timers = new Map<NodeJS.Timeout, () => void>();
  private sent: Sent[] = [];
  /** 클릭과 관계없이 나간 변경 요청의 수 */
  private readonly background = new Map<string, number>();
  private clicking = false;
  private readonly log: ChaosRequest[] = [];

  constructor(private readonly o: AttackOptions) {
    this.target = originKey(o.baseUrl);
  }

  /** 지연 공격에서 API 하나가 더 걸리는 시간 */
  get delayMs(): number { return this.o.config.mode === 'api_delay' ? this.o.config.delayMs : 0; }

  /** 다른 처리기를 붙이기 전에 부른다. */
  async attach(browser: Browser, context: BrowserContext): Promise<void> {
    const { config } = this.o;
    if (config.mode === 'double_click') {
      context.on('request', (r) => this.noteSent(r));
      // fetch는 본문이 다 오기 전에 이행되므로 응답이 온 때를 끝으로 본다.
      const done = (r: Request, failed: boolean) => { const s = this.sent.find((x) => x.request === r); if (s && s.end === undefined) Object.assign(s, { end: Date.now(), failed }); };
      context.on('response', (res) => done(res.request(), res.status() >= 500 || res.status() === 429));
      context.on('requestfailed', (r) => done(r, true));
      return;
    }
    const finish = (r: Request) => { const h = this.holds.get(r); if (h) h.entry.durationMs = Date.now() - h.at; };
    context.on('requestfinished', finish);
    context.on('requestfailed', finish);
    if (config.mode === 'api_error') {
      const { statusCode: status } = config;
      await context.route('**/*', (route) => {
        const r = route.request();
        if (!this.aims(r)) return route.fallback().catch(() => {});
        this.faults.add(r);
        this.note(r, { status });
        return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error: 'QA_PILOT_CHAOS_INJECTED', status }) }).catch(() => {});
      });
      return;
    }
    context.on('request', (r) => { if (!r.redirectedFrom() && this.aims(r)) this.holds.set(r, { at: Date.now(), entry: this.entry(r) }); });
    this.cdp = await browser.newBrowserCDPSession();
    this.cdp.on('Fetch.requestPaused', (e) => this.hold(e as Paused));
    await this.cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'XHR', requestStage: 'Response' }, { urlPattern: '*', resourceType: 'Fetch', requestStage: 'Response' }] });
  }

  /** 공격을 멈추고 붙잡고 있던 응답을 모두 놓아준다. 여러 번 불러도 된다. */
  stop(): void {
    this.on = false;
    for (const [timer, release] of this.timers) { clearTimeout(timer); release(); }
    this.timers.clear();
  }

  /** 이 공격이 돌려준 오류 응답인지 */
  injected(r: Request): boolean { return this.faults.has(r); }
  /** 이 공격이 지금까지 응답을 붙잡은 시간 */
  heldFor(r: Request): number {
    const h = this.holds.get(r);
    return h?.from === undefined ? 0 : (h.to ?? Date.now()) - h.from;
  }
  get requests(): ChaosRequest[] {
    const list = this.o.config.mode === 'api_delay' ? [...this.log].sort((a, b) => (b.durationMs ?? Infinity) - (a.durationMs ?? Infinity) || 0) : this.log;
    return list.slice(0, MAX_CHAOS_ITEMS);
  }

  // ── API ──
  private aims(r: Request): boolean {
    if (!this.on || !isApi(r)) return false;
    try { if (originKey(r.url()) !== this.target) return false; } catch { return false; }
    if (this.o.config.mode !== 'double_click' && this.o.config.target === 'first_api') {
      if (this.firstUsed) return false;
      this.firstUsed = true;
    }
    return true;
  }
  private entry(r: Request): ChaosRequest {
    return { stepIndex: this.o.stepIndex(), method: r.method(), path: pathOf(r.url(), this.o.scrub) };
  }
  private note(r: Request, extra: Partial<ChaosRequest>): void {
    const hold = this.holds.get(r) ?? { at: Date.now(), entry: this.entry(r) };
    this.holds.set(r, hold);
    Object.assign(hold.entry, extra);
    this.strike();
    // 계속 폴링하는 화면에서도 메모리가 끝없이 늘지 않게 한다.
    if (this.log.length < 500) this.log.push(hold.entry);
  }
  private strike(): void {
    this.applied++;
    this.lastAt = Date.now();
    this.startedAt ??= this.lastAt;
  }
  private hold(e: Paused): void {
    const release = () => void this.cdp?.send('Fetch.continueRequest', { requestId: e.requestId }).catch(() => {});
    const url = e.request.url.split('#')[0];
    const found = this.on && e.responseStatusCode !== undefined && [...this.holds].find(([r, h]) => h.from === undefined && r.method() === e.request.method && r.url().split('#')[0] === url);
    if (!found) return release();
    const [request, hold] = found;
    hold.from = Date.now();
    this.note(request, { injectedMs: this.delayMs });
    const timer = setTimeout(() => { this.timers.delete(timer); hold.to = Date.now(); release(); }, this.delayMs);
    this.timers.set(timer, () => { hold.to = Date.now(); release(); });
  }

  // ── 더블클릭 ──
  private noteSent(r: Request): void {
    if (!this.on || r.redirectedFrom() || !MUTATION.test(r.method()) || !(isApi(r) || r.isNavigationRequest()) || !isAllowedUrl(r.url(), this.o.allowedHosts)) return;
    const { origin, pathname } = new URL(r.url());
    const body = r.postDataBuffer();
    if (r.method() === 'POST' && (LOOKUP.test(pathname) || (body && isGraphqlRead(pathname, body.toString('utf8'))))) return;
    const headers = r.headers();
    const route = `${r.method()} ${origin}${pathname}`;
    const key = `${route} ${bodyHash(body, headers['content-type'])}`;
    if (!this.clicking) return void this.background.set(key, (this.background.get(key) ?? 0) + 1);
    this.sent.push({ request: r, key, route, idempotency: headers['idempotency-key'] ?? headers['x-idempotency-key'], logging: isLogging(r.method(), pathname), step: this.o.stepIndex(), start: Date.now() });
  }

  private record(click: ChaosClick): void {
    this.clickCount++;
    if (click.outcome === 'skipped') this.skipped++;
    else this.strike();
    if (click.outcome === 'clicked') this.pressed++;
    if (this.clicks.length < MAX_CHAOS_ITEMS) this.clicks.push(click);
  }

  /** 한 번 누르고, 곧바로 같은 요소를 한 번 더 누른다. 첫 클릭이 실패하면 평소처럼 던진다. */
  async click(target: Locator, timeoutMs: number): Promise<void> {
    const { config, signal } = this.o;
    if (config.mode !== 'double_click') return target.click();
    const stepIndex = this.o.stepIndex();
    const element = await target.elementHandle({ timeout: timeoutMs });
    if (!element) return target.click();
    const reason = await whyNotTwice(element);
    if (reason) {
      await target.click();
      return this.record({ stepIndex, outcome: 'skipped', reason });
    }
    const armed = await element.evaluateHandle(arm, config.intervalMs);
    const began = Date.now();
    const page = target.page();
    const url = page.url();
    const gone = (): Pushed => ({ outcome: 'navigated' });
    const first = armed.evaluate((a) => a.first).catch(() => undefined);
    const result = armed.evaluate((a) => a.result).catch(gone);
    this.sent = [];
    this.clicking = true;
    try {
      try {
        await element.click();
      } catch (e) {
        await raceTimeout(armed.evaluate((a) => a.cancel()).catch(() => {}), 1000, undefined);
        throw e;
      }
      // 첫 클릭이 화면을 이동시켰거나 다른 곳에 닿았으면 결과가 오지 않는다.
      const late = await raceTimeout(first, 1000, null, signal);
      if (late === null) {
        await raceTimeout(armed.evaluate((a) => a.cancel()).catch(() => {}), 1000, undefined);
        return this.record({ stepIndex, outcome: 'skipped', reason: '첫 클릭이 이 요소에 전달되지 않아 한 번 더 누르지 않았습니다.' });
      }
      const pushed = await raceTimeout(result, config.intervalMs + 3000, gone(), signal);
      const at = late ?? began;
      if (pushed.outcome === 'clicked') await sleep(Math.max(0, at + config.windowMs - Date.now()), signal);
      const moved = () => pushed.outcome === 'navigated' || page.url() !== url;
      const changed = () => this.sent.some((s) => !s.logging);
      // 화면을 먼저 옮기고 요청을 보내는 앱이 있어 조금 더 본다.
      if (moved() && !changed()) await sleep(300, signal);
      const interval = pushed.ms !== undefined ? { intervalMs: pushed.ms } : {};
      // 링크처럼 화면만 옮기는 클릭은 막은 것이 아니라 중복될 것이 없는 클릭이다. 이동이 얼마나 빨랐는지에 따라 판정이 달라지면 안 된다.
      const harmless = moved() && !changed();
      // 2차 클릭의 결과를 받기 전에 난 오류도 공격 뒤의 것이다.
      if (!harmless || pushed.outcome === 'clicked') this.startedAt ??= at;
      if (harmless) this.strayed ||= pushed.outcome === 'clicked';
      if (harmless) this.record({ stepIndex, outcome: 'skipped', ...interval, reason: '변경 요청 없이 화면만 옮기는 클릭이라 중복될 것이 없습니다.' });
      else this.record({ stepIndex, outcome: pushed.outcome, ...interval });
      if (pushed.outcome !== 'clicked' && pushed.outcome !== 'navigated') return;
      await sleep(Math.max(0, at + config.windowMs - Date.now()), signal);
      this.findDuplicates({ first: at, second: pushed.at ?? at + config.intervalMs }, at + config.windowMs, stepIndex);
    } finally {
      this.clicking = false;
      void armed.dispose().catch(() => {});
      void element.dispose().catch(() => {});
    }
  }

  private findDuplicates(times: ClickTimes, until: number, stepIndex: number): void {
    const seen = this.sent.filter((s) => s.start <= until && (this.background.get(s.key) ?? 0) < 2);
    const groups = (by: 'key' | 'route') => [...new Set(seen.map((s) => s[by]))].map((k) => seen.filter((s) => s[by] === k));
    for (const group of groups('key')) {
      // 같은 멱등 키를 보냈으면 서버가 한 번만 처리할 수 있다.
      const keys = new Set(group.map((s) => s.idempotency));
      if ((keys.size === 1 && !keys.has(undefined)) || !causedByClicks(group, times)) continue;
      if (group[0]!.logging) continue;
      this.duplicateCount++;
      const { request } = group[0]!;
      if (this.duplicates.length < MAX_CHAOS_ITEMS) this.duplicates.push({ stepIndex, method: request.method(), path: pathOf(request.url(), this.o.scrub), count: group.length, intervalMs: Math.round(times.second - times.first) });
    }
    for (const group of groups('route')) {
      if (group[0]!.logging) {
        const { request } = group[0]!;
        if (causedByClicks(group, times)) this.logs.add(`${request.method()} ${pathOf(request.url(), this.o.scrub)}`);
      } else if (new Set(group.map((s) => s.key)).size === group.length && causedByClicks(group, times)) this.similar++;
    }
  }
}
