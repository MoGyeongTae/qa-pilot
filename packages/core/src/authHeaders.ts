import type { Browser, BrowserContext, CDPSession, Page, Request } from 'playwright';
import { MASK, redactText } from './redact.js';
import { originKey } from './url.js';

/** 등록한 사이트의 요청에만 붙이는 인증 헤더. 값은 모두 비밀이므로 기록이나 오류 문구에 넣지 않는다. */
export interface ExtraHeaders {
  /** 헤더를 받을 주소. 스킴, 호스트, 포트가 모두 같은 요청에만 붙인다. */
  origin: string;
  headers: Record<string, string>;
}

// ── 이름과 값의 검사 ──
export const MAX_AUTH_HEADERS = 10;
export const MAX_HEADER_NAME = 64;
export const MAX_HEADER_VALUE = 4096;
/** 이보다 짧은 값은 흔한 글자까지 가리게 되므로 기록에서 가리지 않는다. */
export const MIN_MASKED = 6;

/** 연결과 본문의 형식, 브라우저가 정하는 출처 정보, 쿠키를 바꾸는 헤더. 바꾸면 요청이 깨지거나 사이트가 다르게 동작한다. */
const RESERVED = new Set([
  'host', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'upgrade', 'te', 'trailer', 'expect', 'via', 'date',
  'content-type', 'content-encoding', 'accept-encoding', 'cookie', 'cookie2', 'set-cookie', 'origin', 'referer', 'user-agent',
]);
const RESERVED_PREFIX = /^(proxy|sec|access-control)-/;

/** 헤더 이름 칸에 토큰을 잘못 넣은 것으로 보이는지. 이름은 화면과 리포트에 그대로 남는다. */
function looksLikeToken(name: string): boolean {
  const turns = (s: string) => (s.match(/[a-z](?=\d)|\d(?=[a-z])/gi) ?? []).length;
  return redactText(name) !== name || turns(name) >= 6 || name.split(/[-_.]/).some((s) => s.length >= 24 || (s.length >= 12 && turns(s) >= 3) || /^\d{8,}$/.test(s));
}

/** 헤더 하나를 확인해 정리한다. 비밀 값일 수 있으므로 오류 문구에 입력한 내용을 넣지 않는다. */
export function checkAuthHeader(rawName: string, rawValue: string): { name: string; value: string } {
  const name = rawName.trim();
  const value = rawValue.replace(/^[ \t]+|[ \t]+$/g, '');
  if (!name) throw new Error('헤더 이름을 입력해 주세요.');
  if (name.length > MAX_HEADER_NAME) throw new Error(`헤더 이름은 ${MAX_HEADER_NAME}자까지 쓸 수 있습니다.`);
  if (!/^[!#$%&'*+.^_`|~\w-]+$/.test(name)) throw new Error('헤더 이름에는 영문, 숫자와 -, _ 같은 일부 기호만 쓸 수 있습니다. 콜론(:)과 값은 넣지 마세요.');
  const key = name.toLowerCase();
  if (RESERVED.has(key) || RESERVED_PREFIX.test(key)) throw new Error('브라우저가 직접 정하는 헤더라 등록할 수 없습니다. 쿠키가 필요하면 로그인 세션을 저장해 주세요.');
  if (looksLikeToken(name) || name === value) throw new Error('헤더 이름 칸에 토큰으로 보이는 값이 있어 저장하지 않았습니다. 이름은 화면과 리포트에 그대로 보입니다. 이름과 값을 바꿔 넣었는지 확인해 주세요.');
  if (!value) throw new Error('헤더 값을 입력해 주세요.');
  if (/[\r\n\0]/.test(rawValue)) throw new Error('헤더 값에 줄바꿈이나 제어 문자가 있어 저장하지 않았습니다. 한 줄로 붙여 넣어 주세요.');
  if (value.length > MAX_HEADER_VALUE) throw new Error(`헤더 값은 ${MAX_HEADER_VALUE.toLocaleString('en-US')}자까지 쓸 수 있습니다.`);
  if (/[^\x20-\x7e]/.test(value)) throw new Error('헤더 값에는 영문, 숫자, 기호만 쓸 수 있습니다.');
  return { name, value };
}

// ── 가리기 ──
/** 값 안에서 따로 새어도 비밀인 부분. `Bearer abc`의 abc, `Basic …`을 풀어낸 비밀번호, `token="abc"`의 abc다. */
function partsOf(value: string): string[] {
  const parts = [value];
  const scheme = /^([\w-]+)\s+(\S.*)$/.exec(value);
  if (scheme) {
    parts.push(scheme[2]!);
    if (/^basic$/i.test(scheme[1]!)) {
      const pair = Buffer.from(scheme[2]!, 'base64').toString('utf8');
      const colon = pair.indexOf(':');
      if (colon >= 0) parts.push(pair, pair.slice(colon + 1));
    }
  }
  for (const m of value.matchAll(/[\w-]+="([^"]+)"/g)) parts.push(m[1]!);
  return parts;
}
/** 기록과 AI 프롬프트에서 가릴 값. 긴 것부터다. */
export const headerSecrets = (values: readonly string[]): string[] =>
  [...new Set(values.flatMap(partsOf))].filter((s) => s.trim().length >= MIN_MASKED).sort((a, b) => b.length - a.length);
/** 너무 짧아 headerSecrets에서 빠진 부분 */
export const shortSecrets = (values: readonly string[]): string[] => [...new Set(values.flatMap(partsOf).map((s) => s.trim()))].filter((s) => s && s.length < MIN_MASKED);
/** 값이나 그 비밀 부분이 너무 짧아 기록에서 다 가릴 수 없는지 */
export const isTooShortToMask = (value: string): boolean => partsOf(value).some((s) => s.trim().length < MIN_MASKED);

/** 주소, 폼, JSON 안에서 바뀐 표기까지 */
function formsOf(secret: string): string[] {
  const uri = encodeURIComponent(secret);
  const lower = (s: string) => s.replace(/%[0-9A-F]{2}/g, (x) => x.toLowerCase());
  const form = new URLSearchParams([['', secret]]).toString().slice(1);
  // 화면은 이어진 공백을 하나로 보여 준다.
  const shown = secret.replace(/\s+/g, ' ');
  return [...new Set([secret, uri, lower(uri), form, lower(form), encodeURI(secret), JSON.stringify(secret).slice(1, -1), ...(shown.length >= MIN_MASKED ? [shown] : [])])];
}
/** 가릴 표기가 하나라도 있는지. CSS 선택자에서 역슬래시로 바뀐 글자는 되돌려서도 본다. */
export function hasSecret(text: string, secrets: Iterable<string>): boolean {
  const plain = text.replace(/\\(?:([0-9a-f]{1,6})\s?|(.))/gi, (_m, hex: string | undefined, c: string) => (hex ? String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff)) : c));
  return [...secrets].some((s) => formsOf(s).some((form) => text.includes(form) || plain.includes(form)));
}
/** 글에서 비밀 값을 찾아 바꾼다. */
export function replaceSecrets(text: string, secrets: Iterable<string>, by: (index: number) => string = () => MASK): string {
  let out = text;
  let i = 0;
  for (const s of secrets) {
    for (const form of formsOf(s)) out = out.split(form).join(by(i));
    i++;
  }
  return out;
}

/** 길이를 줄인 글의 끝에 비밀 값의 앞부분만 남은 것까지 가린다. */
export function replaceCut(text: string, secrets: readonly string[]): string {
  const out = replaceSecrets(text, secrets);
  for (const form of secrets.flatMap(formsOf)) {
    for (let n = Math.min(out.length, form.length - 1); n >= MIN_MASKED; n--) if (out.endsWith(form.slice(0, n))) return out.slice(0, -n) + MASK;
  }
  return out;
}

// ── 붙이기 ──
interface Paused { requestId: string; networkId?: string; request: { url: string; method: string; headers: Record<string, string> } }
type Decision = { key: string; allow: boolean };
/** 이 주소가 헤더를 받을 사이트인지 */
export function isHeaderTarget(url: string, extra: Pick<ExtraHeaders, 'origin'>): boolean {
  try { return /^https?:/.test(url) && originKey(url) === originKey(extra.origin); } catch { return false; }
}
const NOT_SAFE = '인증 헤더를 등록한 사이트에만 보내도록 준비하지 못해 실행하지 않았습니다.';

/**
 * 브라우저에서 나가는 요청에 인증 헤더를 붙인다. 이 브라우저는 다른 실행과 함께 쓰지 않는다.
 *
 * Playwright의 `route.continue({ headers })`는 리다이렉트로 이어진 요청에도 같은 헤더를 붙이고 그때는 처리기를 부르지 않으므로,
 * 등록한 사이트가 외부로 리다이렉트하면 토큰이 외부로 나간다. 그래서 두 단계로 나눈다.
 * 1. `context.route`에서 누가 보낸 요청인지만 판단하고 요청은 바꾸지 않는다.
 * 2. 네트워크에 가장 가까운 브라우저 수준의 CDP Fetch가 리다이렉트의 단계마다 멈추고, 그 단계의 주소가 등록한 사이트일 때만 붙인다.
 * 1의 판단이 없는 요청에는 붙이지 않는다. 확신할 수 없으면 헤더 없이 보낸다.
 */
export class HeaderGate {
  private readonly target: Pick<ExtraHeaders, 'origin'>;
  private readonly headers: { name: string; value: string }[];
  /** 보낸 쪽을 판단했지만 아직 네트워크 단계에 오지 않은 요청 */
  private readonly waiting = new Map<Request, Decision>();
  /** 네트워크 단계의 요청 id별 판단. 리다이렉트로 이어져도 id는 같다. */
  private readonly decided = new Map<string, boolean>();
  /** 앱이 직접 이동시키고 있는 페이지 */
  private readonly driving = new Set<Page>();

  private constructor(private readonly cdp: CDPSession, extra: ExtraHeaders) {
    this.target = { origin: extra.origin };
    this.headers = Object.entries(extra.headers).map(([name, value]) => ({ name, value }));
  }
  /** 컨텍스트를 만들기 전에 부른다. 그래야 첫 요청부터 거친다. */
  static async open(browser: Browser, extra: ExtraHeaders): Promise<HeaderGate> {
    try {
      const cdp = await browser.newBrowserCDPSession();
      const gate = new HeaderGate(cdp, extra);
      cdp.on('Fetch.requestPaused', (e) => void gate.pass(e as Paused));
      // 외부로 이어진 단계도 멈춰야 하므로 주소로 거르지 않는다.
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
      return gate;
    } catch {
      throw new Error(NOT_SAFE);
    }
  }

  async attach(context: BrowserContext): Promise<void> {
    const forget = (r: Request) => void this.waiting.delete(r);
    context.on('requestfinished', forget);
    context.on('requestfailed', forget);
    await context.route('**/*', (route) => {
      const r = route.request();
      const h = r.headers();
      try {
        this.waiting.set(r, { key: keyOf(r.method(), r.url(), h.referer, h.origin), allow: this.fromSite(r, context) });
      } catch {
        return route.abort().catch(() => {});
      }
      return route.fallback().catch(() => {});
    });
  }
  /** 앱이 시킨 이동. 외부 화면에 있다가 돌아올 때도 헤더를 붙인다. */
  async drive<T>(page: Page, go: () => Promise<T>): Promise<T> {
    this.driving.add(page);
    try { return await go(); } finally { this.driving.delete(page); }
  }

  private async pass(e: Paused): Promise<void> {
    try {
      const list = this.headersFor(e);
      await this.cdp.send('Fetch.continueRequest', { requestId: e.requestId, ...(list ? { headers: list } : {}) });
    } catch {
      // 붙일지 정하지 못한 요청은 헤더 없이 보내지 않고 실패시킨다. 이미 취소된 요청이면 이것도 실패한다.
      await this.cdp.send('Fetch.failRequest', { requestId: e.requestId, errorReason: 'Failed' }).catch(() => {});
    }
  }
  /** 바꿔 보낼 헤더 전체. 바꿀 것이 없으면 null */
  private headersFor({ networkId, request: { url, method, headers } }: Paused): { name: string; value: string }[] | null {
    const now = Object.entries(headers).map(([name, value]) => ({ name, value }));
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    // 쿠키와 Referer는 넘기지 않으면 브라우저가 단계마다 스스로 정한다. Referer를 넘기면 그 값이 굳어,
    // 외부로 리다이렉트될 때 주소만 남기지 않고 경로와 쿼리까지 보낸다.
    const without = (drop: (h: { name: string; value: string }) => boolean) => now.filter((h) => !same(h.name, 'cookie') && !same(h.name, 'referer') && !drop(h));
    if (this.isSite(url)) {
      if (method === 'OPTIONS' || networkId === undefined || !this.allowed(networkId, method, url, headers)) return null;
      return [...without((h) => this.headers.some((x) => same(x.name, h.name))), ...this.headers];
    }
    // 처음에 외부로 나간 요청도 여기서 판단을 가져가야, 같은 주소의 다음 요청과 섞이지 않는다.
    if (networkId !== undefined) this.allowed(networkId, method, url, headers);
    const ours = (h: { name: string; value: string }) => this.headers.some((x) => same(x.name, h.name) && x.value === h.value);
    return now.some(ours) ? without(ours) : null;
  }
  private allowed(id: string, method: string, url: string, headers: Record<string, string>): boolean {
    const known = this.decided.get(id);
    if (known !== undefined) return known;
    const header = (name: string) => Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1];
    const key = keyOf(method, url, header('referer'), header('origin'));
    const mine = [...this.waiting].filter(([, d]) => d.key === key);
    // 구분할 수 없는 요청이 함께 있고 그중 하나라도 외부가 보낸 것이면 붙이지 않는다. 붙일 수 있는 판단부터 써서 없앤다.
    const allow = mine.length > 0 && mine.every(([, d]) => d.allow);
    const used = mine.find(([, d]) => d.allow) ?? mine[0];
    if (used) this.waiting.delete(used[0]);
    this.decided.set(id, allow);
    return allow;
  }

  // ── 누가 보냈는지 ──
  private isSite(url: string): boolean {
    return isHeaderTarget(url, this.target);
  }
  /** 문서의 주소가 등록한 사이트인지. 빈 문서는 만든 쪽을 따르므로 null */
  private ownsDocument(url: string): boolean | null {
    if (url === '' || url.startsWith('about:')) return null;
    return this.isSite(url.replace(/^blob:/, ''));
  }
  /** 등록한 사이트의 화면이나 앱이 보낸 요청인지. 외부 iframe이나 외부 페이지가 로그인된 요청을 대신 보내지 못하게 한다. */
  private fromSite(r: Request, context: BrowserContext): boolean {
    const { referer, origin } = r.headers();
    const source = origin && origin !== 'null' ? origin : referer;
    const navigation = r.isNavigationRequest();
    let frame: ReturnType<Request['frame']> | null = null;
    try { frame = r.frame(); } catch { /* 새 창의 첫 요청에는 아직 프레임이 없다 */ }
    if (!frame && !navigation) return false;
    if (navigation && frame && !frame.parentFrame() && this.driving.has(frame.page())) return true;
    if (source !== undefined && !this.isSite(source)) return false;

    const chain: (boolean | null)[] = [];
    for (let f = frame; f; f = f.parentFrame()) chain.push(this.ownsDocument(f.url()));
    if (chain.includes(false)) return false;
    if (source !== undefined) return true;
    // 보낸 쪽이 Referer를 숨겼다. 아직 주소가 없는 문서의 요청이면 누구의 것인지 알 수 없다.
    if (!navigation) return chain[0] === true;
    // 최상위 이동은 외부 iframe이 시켰을 수도 있다. 브라우저가 SameSite=Lax 쿠키를 보내는 GET만 허용한다.
    if (frame?.parentFrame() || r.method() === 'GET') return true;
    return !context.pages().some((p) => p.frames().some((f) => this.ownsDocument(f.url()) === false));
  }
}
const keyOf = (method: string, url: string, referer = '', origin = '') => [method, url.split('#')[0], referer, origin].join('\n');
