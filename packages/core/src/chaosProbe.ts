import type { BrowserContext, Page } from 'playwright';
import { raceTimeout } from './abort.js';
import { isAllowedUrl } from './url.js';

/** 한순간의 화면 상태 */
export interface ScreenState {
  /** 보이는 글자도, 누르거나 볼 수 있는 요소도 없다. */
  blank: boolean;
  /** 개발 서버나 프레임워크의 오류 화면이 보인다. */
  crash: boolean;
  /** 로딩 표시가 보인다. */
  loading: boolean;
  /** 누른 뒤에 진행 중으로 바뀌어 잠겨 있는 버튼의 글자 */
  locked?: string;
  /** 지금 보이는, 진행 중이라고 적힌 잠긴 버튼의 글자 전부. 원래 그런 것도 들어 있다. */
  busy?: string[];
  /** 오류 안내로 보이는 글이 있다. */
  notice: boolean;
  /** 화면이 응답하지 않는다. */
  frozen: boolean;
}

interface Buttons { locked?: string; busy: string[] }
type Watched = Window & { __qaPilotButtons?: () => Buttons };

/**
 * 모든 페이지에 미리 넣는다. 사람의 조작이 화면에 닿기 직전에 버튼들의 상태를 기억해 두었다가, 잠긴 버튼이 조작 때문에 바뀐 것인지 가린다.
 * "판매 중"처럼 처음부터 잠겨 있거나 조작 뒤에 잠긴 채 나타난 버튼은 세지 않는다.
 */
function rememberButtons(): void {
  const w = window as unknown as Watched;
  const BUTTON = 'button,input[type="submit"],input[type="button"],[role="button"]';
  // 뒤에 진행률이나 줄임표가 붙을 수 있다. 영어는 첫 낱말만 본다.
  const PROGRESS = /([가-힣]\s?중(입니다|이에요|이예요)?|^[a-z]{2,}ing\b[^.…]{0,20}|^please wait)[\s.…·\d%()/]*$/i;
  const DOTS = /(\.{2,}|…)/;
  // 처리가 끝난 뒤의 상태를 나타내는 말. 줄임표가 있으면 진행 중으로 본다.
  const STATE = /^(구독|이용|사용|참여|팔로우|팔로잉|판매|준비|진행|운영|영업|모집|대기|심사|검토|배송|방송|상영|공개|재생|실행)\s?중|^(following|pending|upcoming|coming|existing|missing|trending|nothing)\b/i;
  const idle = new WeakSet<Element>();
  const pressed: { element: Element; parent: Node | null; label: string; x: number; y: number }[] = [];
  const labelOf = (e: Element) => ((e as HTMLElement).innerText || (e as HTMLInputElement).value || e.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
  const progress = (e: Element) => {
    if (!e.matches(':disabled') && e.getAttribute('aria-disabled') !== 'true') return null;
    const label = labelOf(e);
    return label.length <= 40 && PROGRESS.test(label) && (DOTS.test(label) || !STATE.test(label)) ? label : null;
  };
  const buttons = (root: Document | ShadowRoot): Element[] => [...root.querySelectorAll(BUTTON), ...[...root.querySelectorAll('*')].flatMap((e) => (e.shadowRoot ? buttons(e.shadowRoot) : []))];
  const remember = (ev: Event) => {
    for (const b of buttons(document)) if (progress(b) === null) idle.add(b);
    const element = ev.composedPath().find((n): n is Element => n instanceof Element && n.matches(BUTTON));
    if (!element) return;
    const box = element.getBoundingClientRect();
    pressed.push({ element, parent: element.parentNode, label: labelOf(element).toLowerCase(), x: box.x + box.width / 2 + scrollX, y: box.y + box.height / 2 + scrollY });
    if (pressed.length > 20) pressed.shift();
  };
  for (const type of ['pointerdown', 'click', 'keydown', 'submit']) w.addEventListener(type, remember, true);
  /** 누른 버튼을 없애고 그 자리에 새로 그린 버튼인지. 글자의 앞부분이 같거나 줄임표가 있어야 한다. */
  const replaced = (b: Element, label: string) => pressed.some((p) => {
    if (p.element.isConnected) return false;
    const box = b.getBoundingClientRect();
    const near = Math.abs(box.x + box.width / 2 + scrollX - p.x) <= 60 && Math.abs(box.y + box.height / 2 + scrollY - p.y) <= 30;
    const stem = label.toLowerCase().slice(0, /^[a-z]/i.test(label) ? 3 : 2);
    return (near || b.parentNode === p.parent) && (DOTS.test(label) || p.label.startsWith(stem));
  });
  Object.defineProperty(w, '__qaPilotButtons', { value: (): Buttons => {
    const found = buttons(document).flatMap((b) => {
      const label = progress(b);
      const box = b.getBoundingClientRect();
      return label !== null && box.width > 0 && box.height > 0 && b.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ? [{ b, label }] : [];
    });
    const locked = found.find(({ b, label }) => idle.has(b) || replaced(b, label))?.label;
    return { ...(locked === undefined ? {} : { locked }), busy: found.map((f) => f.label) };
  } });
}
/** 페이지를 열기 전에 부른다. */
export const watchButtons = (context: BrowserContext): Promise<unknown> => context.addInitScript(rememberButtons);

/** 페이지 안에서 실행한다. 열린 Shadow DOM까지 본다. */
function inspect(): Omit<ScreenState, 'frozen'> {
  const CONTENT = 'a[href],button,input:not([type=hidden]),select,textarea,img,svg,canvas,video,audio[controls],iframe,object,embed,[role="button"],[role="img"]';
  const CRASH = 'vite-error-overlay,[data-nextjs-dialog],[data-nextjs-dialog-overlay],iframe#webpack-dev-server-client-overlay';
  const NAMED = /(^|[^a-z])(spinner|loading|loader|skeleton|shimmer)(?![a-z])|(Spinner|Loading|Loader|Skeleton)(?![a-z])/;
  const LOADING_TEXT = /^[\s.…·]*(loading|please wait|로딩 ?중|불러오는 중|불러오고 있|처리 ?중|잠시만 기다려)[^\n]{0,20}$/i;
  const NOTICE_TEXT = /오류|에러|실패|문제가 (발생|생)|다시 시도|불러오지 못|불러올 수 없|잠시 후|\b(errors?|failed|failure|try again|went wrong|retry|unavailable|too many requests)\b/i;
  const CRASH_TEXT = /^(Application error: a (client|server)-side exception has occurred|Unexpected Application Error!)/;
  const s = { blank: true, crash: false, loading: false, notice: false };
  const shown = (e: Element, min = 1) => {
    const box = e.getBoundingClientRect();
    return box.width >= min && box.height >= min && e.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  };
  const walk = (root: Document | ShadowRoot) => {
    for (const e of root.querySelectorAll('*')) {
      if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|HEAD|META|LINK|TITLE)$/.test(e.tagName)) continue;
      if (e.shadowRoot) walk(e.shadowRoot);
      // Next는 오류가 없어도 바깥 요소를 넣어 두므로 그 안의 대화상자만 본다.
      if (e.matches(CRASH) && (e.tagName === 'VITE-ERROR-OVERLAY' || shown(e))) s.crash = true;
      let text = '';
      for (const n of e.childNodes) if (n.nodeType === 3) text += n.nodeValue;
      text = text.replace(/\s+/g, ' ').trim();
      const live = text !== '' || e.matches(CONTENT) || e.matches('[aria-busy="true"],[role="progressbar"],progress') || NAMED.test(e.getAttribute('class') ?? '') || e.tagName.includes('-');
      const background = !live && /url\(/.test(getComputedStyle(e).backgroundImage);
      if ((!live && !background) || !shown(e)) continue;
      // 닫힌 Shadow DOM은 안을 볼 수 없으므로 자리를 차지하면 내용이 있는 것으로 본다.
      const closed = e.tagName.includes('-') && !e.shadowRoot && !e.childNodes.length;
      if (text || ((e.matches(CONTENT) || background || closed) && shown(e, 8))) s.blank = false;
      if (CRASH_TEXT.test(text)) s.crash = true;
      if (text.length <= 200 && NOTICE_TEXT.test(text)) s.notice = true;
      if (e.getAttribute('aria-busy') === 'true' || (e.getAttribute('role') === 'progressbar' && !e.hasAttribute('aria-valuenow')) || (e.tagName === 'PROGRESS' && !e.hasAttribute('value')) || LOADING_TEXT.test(text)) s.loading = true;
      // 이름만으로는 로딩 표시인지 알 수 없으므로 계속 움직이는 것만 센다.
      else if (NAMED.test(e.getAttribute('class') ?? '') && (e.tagName === 'IMG' || e.getAnimations({ subtree: true }).some((a) => a.playState === 'running' && a.effect?.getComputedTiming().iterations === Infinity))) s.loading = true;
    }
    for (const e of root.querySelectorAll<HTMLElement>('[role="alert"],[role="alertdialog"],[aria-live="assertive"]')) if (shown(e) && e.innerText.trim()) s.notice = true;
  };
  walk(document);
  return { ...s, ...(window as unknown as Watched).__qaPilotButtons?.() };
}

/** 등록한 사이트의 프레임만 본다. 빈 화면은 바깥 문서로만 정한다. */
export async function screenState(page: Page, allowedHosts: readonly string[], signal: AbortSignal): Promise<ScreenState> {
  const main = page.mainFrame();
  const frames = page.frames().filter((f) => f === main || isAllowedUrl(f.url(), allowedHosts));
  const read = Promise.all(frames.map((f) => f.evaluate(inspect).then((s) => ({ ...s, blank: f === main && s.blank }), () => null)));
  const states = await raceTimeout(read, 5_000, null, signal);
  if (!states) return { blank: false, crash: false, loading: false, notice: false, frozen: true };
  const any = (k: 'blank' | 'crash' | 'loading' | 'notice') => states.some((s) => s?.[k]);
  const locked = states.find((s) => s?.locked !== undefined)?.locked;
  return { blank: any('blank'), crash: any('crash'), loading: any('loading'), notice: any('notice'), frozen: false, ...(locked === undefined ? {} : { locked }), busy: states.flatMap((s) => s?.busy ?? []) };
}

// ── 공격 뒤의 검사 ──
/**
 * 기다리는 시간(ms). React Query의 기본 재시도(1초, 2초, 4초 뒤)가 끝나는 7초보다 길게 잡아, 다시 시도하는 동안의 로딩을 고착으로 보지 않는다.
 * busy는 요청이 아직 오가거나 막 주입했을 때까지 늘리는 한도다. quiet는 늦게 오는 오류로 화면이 무너지는지 보려고 마지막 주입 뒤에 기다리는 시간이고,
 * 계속 폴링하는 앱에서는 조용해지지 않으므로 watch까지만 기다린다.
 */
export const PROBE = { loading: 12_000, blank: 5_000, busy: 20_000, quiet: 1_500, watch: 5_000, every: 250 } as const;

export type ScreenProblem = 'blank_screen' | 'render_crash' | 'stuck_loading';
export const SCREEN_MESSAGES: Record<ScreenProblem, string> = {
  blank_screen: '화면에 글자도 조작할 요소도 없습니다(빈 화면).',
  render_crash: '렌더링이 중단되어 오류 화면이 나왔습니다.',
  stuck_loading: '로딩 표시가 끝나지 않습니다(무한 로딩).',
};
export interface ProbeOptions {
  state: () => Promise<ScreenState>;
  /** 로딩 표시도 볼지. 더블클릭에서는 보지 않는다. */
  loading: boolean;
  /** 응답을 기다리는 API가 있는지 */
  pending: () => boolean;
  /** 마지막으로 주입한 시각. 없으면 0 */
  lastAt: () => number;
  /** 지연 공격에서 API 하나가 더 걸리는 시간 */
  delayMs: number;
  sleep: (ms: number) => Promise<void>;
}

/** 화면이 안정될 때까지 지켜본다. 문제가 정한 시간 동안 이어졌을 때만 돌려준다. */
export async function watchScreen(o: ProbeOptions): Promise<{ problem: ScreenProblem | null; notice: boolean; waitedMs: number; /** 로딩 때문에 멈췄을 때 잠겨 있던 버튼의 글자 */ locked?: string; /** 마지막으로 본 화면 */ last: ScreenState }> {
  const begin = Date.now();
  let notice = false;
  let badSince: number | undefined;
  let goodSince: number | undefined;
  for (;;) {
    const s = await o.state();
    const now = Date.now();
    const end = (problem: ScreenProblem | null) => ({ problem, notice, waitedMs: now - begin, last: s, ...(problem === 'stuck_loading' && !s.loading && !s.frozen && s.locked !== undefined ? { locked: s.locked } : {}) });
    notice ||= s.notice;
    if (s.crash) return end('render_crash');
    const stuck = s.frozen || (o.loading && (s.loading || s.locked !== undefined));
    const quiet = !o.pending() && now - o.lastAt() >= PROBE.quiet;
    if (s.blank || stuck) {
      goodSince = undefined;
      badSince ??= now;
      const base = o.loading ? PROBE.loading : PROBE.blank;
      if (now - badSince >= (quiet ? base : PROBE.busy + o.delayMs)) return end(stuck ? 'stuck_loading' : 'blank_screen');
    } else {
      badSince = undefined;
      goodSince ??= now;
      // 로딩 표시가 켜졌다 꺼지기를 되풀이하는 화면은 멈춘 것이 아니다.
      if (now - goodSince >= 2 * PROBE.every && (quiet || now - begin >= PROBE.watch + o.delayMs)) return end(null);
      if (now - begin >= 2 * PROBE.busy) return end(null);
    }
    await o.sleep(PROBE.every);
  }
}
