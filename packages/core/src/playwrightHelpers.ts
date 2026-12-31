import { SENSITIVE, SIGNED_KEY, TOKEN_SHAPES } from './redact.js';
import type { CachedAction } from './types.js';

/**
 * 내보낸 `.spec.ts`에 함께 넣는 헬퍼. 쓰는 것만 골라 넣는다.
 *
 * 앱의 규칙(session.ts, cachedRunner.ts, locator.ts, cache.ts, errorCollector.ts, expectedErrors.ts, authHeaders.ts)을 옮긴 것이라,
 * 그쪽을 고치면 여기도 고쳐야 한다. 같은 입력에서 판정이 같은지는 export-parity-*.test.ts가 비교한다.
 * 내보낸 파일은 사람이 읽고 고치므로 주석도 그 사람에게 쓴다.
 */
export interface Uses {
  actions: ReadonlySet<CachedAction>;
  /** 순번으로 고르는 요소가 있는지 */
  nth: boolean;
  /** 로케이터에 누르는 키가 있는지 */
  pressTarget: boolean;
  /** Base URL의 하위 경로 밖을 가리키는 주소가 있는지 */
  fromHost: boolean;
  /** 첫 조작 뒤에 확인할 근거가 있는 케이스가 있는지 */
  results: boolean;
  /** 오류를 모아 판정하는지 */
  errors: boolean;
  rules: boolean;
  httpPattern: boolean;
  textPattern: boolean;
  sessions: boolean;
  headers: boolean;
}

/** 템플릿 안에서 \` 와 \${ 만 풀고 나머지 역슬래시는 그대로 둔다. */
const ts = (raw: TemplateStringsArray, ...values: string[]) => raw.raw.map((s, i) => s.replace(/\\(?=[`$])/g, '') + (values[i] ?? '')).join('').replace(/^\n/, '').trimEnd();
const when = (on: boolean, text: string) => (on ? `${text}\n` : '');

export function helperCode(u: Uses): string {
  const has = (...actions: CachedAction[]) => actions.some((a) => u.actions.has(a));
  const finds = has('click', 'fill', 'select') || u.pressTarget;
  const mutates = has('goto', 'click', 'fill', 'select', 'press', 'reload', 'go_back');
  const at = u.nth ? ', at?: Nth' : '';
  const pass = u.nth ? ', at' : '';
  const from = u.fromHost ? ', from?: "host"' : '';
  const passFrom = u.fromHost ? ', from' : '';
  const tracksApi = u.results || u.rules;
  const urls = has('goto', 'assert_url');

  return [
    // ── 주소 ──
    ts`
const hostOf = (url: string): string => {
  const { protocol, host } = new URL(url);
  return /^https?:$/.test(protocol) ? host.replace(/^www\./, "") : "";
};
if (!URL.canParse(BASE_URL) || !hostOf(BASE_URL)) throw new Error("BASE_URL은 http나 https로 시작하는 주소여야 합니다.");
/** 등록한 사이트의 주소인지 봅니다. www 유무는 같은 주소로 봅니다. */
const inSite = (url: string): boolean => URL.canParse(url) && hostOf(url) === hostOf(BASE_URL);`,
    urls && ts`
/** BASE_URL 아래의 경로를 주소로 바꿉니다. BASE_URL에 하위 경로가 있으면 그 아래로 봅니다.${u.fromHost ? ' "host"면 호스트의 맨 위부터입니다.' : ''} */
function addressOf(path: string${from}): string {
  const base = new URL(BASE_URL);
  const mount = base.pathname.replace(/\/[^/]*\.[^/]*$/, "").replace(/\/+$/, "");
  const [, name = "", tail = ""] = /^([^?#]*)(.*)$/s.exec(path) ?? [];
  const full = ${u.fromHost ? 'from === "host" ? name : ' : ''}name === "/" ? base.pathname : mount + name;
  return new URL(full + tail, base.origin).toString();
}`,
    ts`
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));${tracksApi || u.errors ? '\nconst isApi = (request: Request) => ["xhr", "fetch"].includes(request.resourceType());' : ''}`,
    u.nth && ts`
/** 같은 요소가 of개일 때 nth번째(0부터)입니다. 개수가 달라지면 다른 요소일 수 있어 실패합니다. */
interface Nth { nth: number; of: number }`,
    finds && ts`
/** 보이는 요소 가운데 하나로 정해질 때까지 기다립니다. */
async function find(target: Locator${at}): Promise<Locator> {
  const visible = target.filter({ visible: true });
  await expect.poll(() => visible.count().catch(() => 0), { message: "보이는 요소의 수: " + target, timeout: 8_000, intervals: [100] }).toBe(${u.nth ? 'at?.of ?? 1' : '1'});
  return ${u.nth ? 'at ? visible.nth(at.nth) : visible' : 'visible'};
}`,
    // ── 검증 ──
    ts`
/** 참이 될 때까지 기다릴 수도 있고, 조작하기 전에 이미 참인지 볼 수도 있는 검증입니다. */
interface Check { what: string; holds: (page: Page) => Promise<boolean> }`,
    has('assert_text_visible', 'assert_text_hidden') && ts`
/** 화면과 iframe 안에 보이는 문구가 하나라도 있는지 봅니다. */
async function textVisible(page: Page, text: string): Promise<boolean> {
  for (const frame of page.frames()) {
    if (await frame.getByText(text).filter({ visible: true }).count().catch(() => 0)) return true;
  }
  return false;
}`,
    has('assert_text_visible') && ts`
const sees = (text: string): Check => ({ what: "보여야 할 문구: " + text, holds: (page) => textVisible(page, text) });`,
    has('assert_text_hidden') && ts`
const hides = (text: string): Check => ({ what: "사라져야 할 문구: " + text, holds: async (page) => !(await textVisible(page, text)) });`,
    has('assert_visible') && ts`
const shows = (target: (page: Page) => Locator${at}): Check => ({
  what: "보여야 할 요소: " + target,
  holds: async (page) => (await target(page).filter({ visible: true }).count().catch(() => 0)) === ${u.nth ? '(at?.of ?? 1)' : '1'},
});`,
    has('assert_url') && ts`
/** 경로 끝의 /는 무시하고, 기대 주소에 쿼리나 해시가 없으면 그 부분은 비교하지 않습니다. */
const urlIs = (path: string${from}): Check => ({
  what: "주소: " + addressOf(path${passFrom}),
  holds: async (page) => {
    const [now, want] = [new URL(page.url()), new URL(addressOf(path${passFrom}))];
    const name = (url: URL) => url.pathname.replace(/\/+$/, "");
    return inSite(now.href) && name(now) === name(want) && (!want.search || now.search === want.search) && (!want.hash || now.hash === want.hash);
  },
});`,
    u.errors && errorCode(u),
    u.sessions && ts`
/** 로그인 상태와 인증 헤더를 읽을 환경 변수의 이름입니다. 값은 이 파일에 적지 마세요. */
interface Session { name: string; storageState?: string; headers?: Record<string, string> }`,
    u.headers && headersCode(u.errors),
    // ── 조작 ──
    ts`
/** 테스트가 조작하는 화면입니다. 새 탭이 열리면 page가 그 탭으로 바뀝니다. */
class App {
  page: Page;
${when(u.errors, '  readonly errors: ErrorGuard;')}  private popups: Page[] = [];
  private blocked: string[] = [];
${when(tracksApi, '  private readonly waiting = new Set<Request>();')}${when(u.results, '  private results: Check[] = [];')}${when(has('set_dialog'), '  private dialog: { accept: boolean; text?: string } = { accept: false };')}
  constructor(page: Page) {
    this.page = page;
    const context = page.context();
${when(u.errors, '    this.errors = new ErrorGuard(context);')}${when(tracksApi, `    context.on("request", (request) => { if (isApi(request)) this.waiting.add(request); });
    context.on("requestfinished", (request) => { this.waiting.delete(request); });
    context.on("requestfailed", (request) => { this.waiting.delete(request); });`)}    context.on("page", (popup) => { this.popups.push(popup); popup.on("filechooser", () => {}); });
    page.on("filechooser", () => {});
    context.on("dialog", (dialog) => { ${has('set_dialog') ? 'void (this.dialog.accept ? dialog.accept(this.dialog.text) : dialog.dismiss()).catch(() => {});' : 'void dialog.dismiss().catch(() => {});'} });
  }

  /** 등록한 사이트 밖으로 화면이 이동하지 못하게 막습니다. */
  async guard(): Promise<void> {
    await this.page.context().route("**/*", (route) => {
      const request = route.request();
      let top = true;
      try { top = request.isNavigationRequest() && !request.frame().parentFrame(); } catch { /* 새 창의 첫 요청에는 아직 프레임이 없습니다. */ }
      if (!top || inSite(request.url())) return route.fallback().catch(() => {});
      this.blocked.push(new URL(request.url()).host || "알 수 없는 주소");
      return route.abort("aborted").catch(() => {});
    });
  }${tracksApi ? `

  /** 응답을 기다리는 API 요청이 있는지 봅니다. */
  get busy(): boolean { return this.waiting.size > 0; }` : ''}`,
    when(has('goto'), ts`
  goto(path: string${from}) {
    const timeout = this.page.url() === "about:blank" ? 30_000 : 20_000;
    return this.act(async () => {}, () => this.page.goto(addressOf(path${passFrom}), { waitUntil: "domcontentloaded", timeout }));
  }`) + when(has('click'), ts`
  click(target: Locator${at}) { return this.act(() => find(target${pass}), (el) => el.click()); }`) + when(has('fill'), ts`
  fill(target: Locator, value: string${at}) { return this.act(() => find(target${pass}), (el) => el.fill(value)); }`) + when(has('select'), ts`
  /** 보이는 이름으로 고르고, 없으면 값으로 고릅니다. */
  select(target: Locator, option: string${at}) {
    return this.act(() => find(target${pass}), (el) => el.selectOption({ label: option }, { timeout: 2_000 }).catch(() => el.selectOption(option, { timeout: 2_000 })));
  }`) + when(has('press'), u.pressTarget ? ts`
  /** target이 없으면 지금 포커스가 있는 곳에 누릅니다. */
  press(key: string, target?: Locator${at}) {
    return this.act(async () => (target ? find(target${pass}) : this.page.keyboard), (to) => to.press(key));
  }` : ts`
  press(key: string) { return this.act(async () => {}, () => this.page.keyboard.press(key)); }`) + when(has('reload'), ts`
  reload() { return this.act(async () => {}, () => this.page.reload({ waitUntil: "domcontentloaded", timeout: 20_000 })); }`) + when(has('go_back'), ts`
  goBack() { return this.act(async () => {}, () => this.page.goBack({ waitUntil: "domcontentloaded", timeout: 8_000 })); }`) + when(has('scroll'), ts`
  async scroll(to: "down" | "up"): Promise<void> {
    await this.page.evaluate((way) => window.scrollBy(0, way * 0.8 * innerHeight), to === "down" ? 1 : -1);
    await this.settle();
  }`) + when(has('wait'), ts`
  async wait(seconds: number): Promise<void> {
    await sleep(seconds * 1_000);
    await this.settle();
  }`) + when(has('set_dialog'), ts`
  /** 이 뒤에 뜨는 대화상자에 답합니다. 부르기 전에는 모두 취소합니다. */
  async answerDialogs(accept: boolean, text?: string): Promise<void> {
    this.dialog = text === undefined ? { accept } : { accept, text };
    await this.settle();
  }`) + ts`

  async check({ what, holds }: Check): Promise<void> {
    await expect.poll(() => holds(this.page), { message: what, timeout: 8_000, intervals: [100] }).toBe(true);
  }
` + when(u.results, ts`


  /** 다음 조작 뒤에 나타나야 할 결과입니다. 조작하기 전부터 모두 참이면 실패합니다. */
  expectChange(...results: Check[]): void { this.results = results; }
  private async assertNotYet(results: Check[]): Promise<void> {
    for (const { holds } of results) if (!(await holds(this.page))) return;
    throw new Error("조작하기 전부터 결과가 모두 참이라 기능이 동작했는지 알 수 없습니다. 이전 실행의 데이터가 남아 있는지 확인해 주세요.");
  }
  /** 기다리던 API가 있으면 3초까지 기다립니다. 기다렸으면 true입니다. */
  private async apiDone(): Promise<boolean> {
    if (!this.busy) return false;
    const end = Date.now() + 3_000;
    do await sleep(100); while (this.busy && Date.now() < end);
    await sleep(100);
    return true;
  }`) + when(mutates, u.results ? ts`

  private async act<T>(ready: () => Promise<T>, run: (found: T) => Promise<unknown>): Promise<void> {
    let found = await ready();
    const results = this.results.splice(0);
    if (results.length) {
      await this.assertNotYet(results);
      if (await this.apiDone()) {
        found = await ready();
        await this.assertNotYet(results);
      }
    }
    await run(found);
    await this.settle();
  }` : ts`

  private async act<T>(ready: () => Promise<T>, run: (found: T) => Promise<unknown>): Promise<void> {
    await run(await ready());
    await this.settle();
  }`) + ts`

  /** 화면이 안정되기를 기다립니다. 새 탭이 열렸으면 따라가고, 등록한 사이트 밖으로 나갔으면 실패합니다. */
  private async settle(): Promise<void> {
    const loaded = async (page: Page) => {
      await page.waitForLoadState("domcontentloaded", { timeout: 2_000 }).catch(() => {});
      await page.waitForLoadState("networkidle", { timeout: 2_000 }).catch(() => {});
    };
    const context = this.page.context();
    await sleep(150);
    await loaded(this.page);
    for (const popup of this.popups.splice(0)) {
      if (popup.isClosed()) continue;
      await loaded(popup);
      if (!inSite(popup.url())) throw new Error("등록한 사이트 밖의 새 창이 열렸습니다.");
      this.page = popup;
    }
    if (this.page.isClosed()) {
      this.page = context.pages().at(-1) ?? (await context.newPage());
      this.popups = [];
    }
    if (this.blocked.length) throw new Error("등록한 사이트 밖으로 이동하려 했습니다: " + this.blocked.join(", "));
    if (this.page.url() !== "about:blank" && !inSite(this.page.url())) throw new Error("등록한 사이트 밖으로 이동했습니다.");
  }
}`,
    fixture(u),
  ].filter((x) => x !== false).join('\n\n').replace(/\n{3,}/g, '\n\n');
}

function fixture(u: Uses): string {
  const guard = u.errors ? `\n    // 본문이 이미 실패했으면 그 이유를 덮지 않습니다.\n    if (testInfo.status === testInfo.expectedStatus) await app.errors.verify(${u.rules ? '() => app.busy' : ''});` : '';
  const body = u.headers ? `    const app = new App(page);
    await app.guard();
    const stop = await sendHeaders(browser, session.headers ?? {});
    try {
      await use(app);${guard.replaceAll('\n', '\n  ')}
    } finally {
      await stop();
    }` : `    const app = new App(page);
    await app.guard();
    await use(app);${guard}`;
  const args = u.headers ? '{ browser, page, session }' : '{ page }';
  return ts`
const test = base.extend<{ ${u.sessions ? 'session: Session; ' : ''}app: App }>({
${when(u.sessions, ts`
  session: [{ name: "비로그인" }, { option: true }],
  // 환경 변수가 없으면 비로그인으로 실행하지 않고 실패합니다.
  storageState: async ({ session }, use) => {
    const missing = [session.storageState, ...Object.values(session.headers ?? {})].filter((name) => name !== undefined && !process.env[name]);
    if (missing.length) throw new Error("'" + session.name + "' 세션으로 실행하려면 환경 변수가 필요합니다: " + missing.join(", "));
    await use(session.storageState ? process.env[session.storageState] : { cookies: [], origins: [] });
  },`)}  app: async (${args}, use${u.errors ? ', testInfo' : ''}) => {
${body}
  },
});`;
}

/** 정규식은 core가 쓰는 것을 그대로 옮긴다. */
function errorCode(u: Uses): string {
  const hide = (text: string) => (u.headers ? `hideValues(${text})` : text);
  return [
  u.rules && ts`
/** 나도 되는 오류입니다. required면 한 번 이상 나야 통과합니다. 패턴의 ••••••에는 아무 글자나 올 수 있습니다. */
interface Rule { kind: "http" | "console" | "pageerror"; status?: number | "4xx" | "5xx"; pattern?: string; required?: boolean }`,
  ts`
interface Failure { kind: "http" | "console" | "pageerror"; status: number; url: string; message: string }

// 토큰이나 비밀번호로 보이는 값은 오류 문구에 남기지 않습니다.
const TOKENS: [RegExp, string][] = [
${TOKEN_SHAPES.map(([shape, by]) => `  [${String(shape)}, ${JSON.stringify(by)}],`).join('\n')}
];
const SECRET_QUERY = [${String(SENSITIVE)}, ${String(SIGNED_KEY)}];
const cut = (text: string, max: number) => (text.length > max ? text.slice(0, max) + "… (" + (text.length - max) + "자 생략)" : text);
const redactText = (text: string) => cut(TOKENS.reduce((out, [shape, by]) => out.replace(shape, by), text), 1_000);
function redactUrl(text: string): string {
  const url = new URL(text);
  for (const key of [...url.searchParams.keys()]) if (SECRET_QUERY.some((name) => name.test(key))) url.searchParams.set(key, "***");
  return cut(url.toString(), 500);
}`,
  (u.httpPattern || u.textPattern) && ts`
/** 대소문자와 공백의 차이를 무시하고 패턴이 들어 있는지 봅니다. */
function contains(text: string, pattern: string): boolean {
  const all = text.replace(/\s+/g, " ").trim().toLowerCase();
  let at = 0;
  return pattern.toLowerCase().split("••••••").every((part) => {
    const found = all.indexOf(part, at);
    at = found + part.length;
    return found >= 0;
  });
}`,
  u.httpPattern && ts`
/** /로 시작하는 패턴은 경로에서만 찾고, 쿼리는 패턴에 ?가 있을 때만 봅니다. */
function urlContains(address: string, pattern: string): boolean {
  if (!URL.canParse(address)) return contains(address, pattern);
  const url = new URL(address);
  if (pattern === "/") return url.pathname === "/";
  const text = (pattern.startsWith("/") ? "" : url.origin) + url.pathname + (pattern.includes("?") ? url.search : "");
  const decode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };
  return contains(text, pattern) || contains(decode(text), pattern);
}`,
  u.rules && ts`
function matches(rule: Rule, { kind, status, ${u.httpPattern ? 'url, ' : ''}${u.textPattern ? 'message ' : ''}}: Failure): boolean {
  if (rule.kind !== kind) return false;
  if (rule.status !== undefined && rule.status !== status && rule.status !== Math.floor(status / 100) + "xx") return false;
  return ${u.httpPattern || u.textPattern ? `!rule.pattern || ${u.httpPattern && u.textPattern ? '(kind === "http" ? urlContains(url, rule.pattern) : contains(message, rule.pattern))' : u.httpPattern ? 'urlContains(url, rule.pattern)' : 'contains(message, rule.pattern)'}` : 'true'};
}`.replace(', }: Failure', ' }: Failure'),
  ts`
/** 등록한 사이트에서 난 오류를 모았다가 테스트가 끝날 때 판정합니다. */
class ErrorGuard {
${when(u.rules, '  private rules: Rule[] = [];\n  private readonly met = new Set<Rule>();')}  private readonly failures: string[] = [];

  constructor(context: BrowserContext) {
    context.on("response", (response) => {
      const request = response.request();
      const status = response.status();
      if (status < 400 || !inSite(request.url())) return;
      // 브라우저가 스스로 찾는 아이콘입니다.
      if (!isApi(request) && new URL(request.url()).pathname.endsWith("/favicon.ico")) return;
      const url = redactUrl(request.url());
      this.add({ kind: "http", status, url, message: "[" + status + "] " + request.method() + " " + url });
    });
    context.on("console", (message) => {
      const { url } = message.location();
      if (message.type() !== "error" || (url && !inSite(url))) return;
      // 앱이 부른 console.error에는 인자가 있고, 브라우저가 남기는 문구에는 없습니다.
      if (message.text() !== "" && !message.args().length) return;
      this.add({ kind: "console", status: 0, url: "", message: redactText(message.text()) });
    });
    context.on("weberror", (event) => {
      const error = event.error();
      const at = /\((https?:[^)]+)\)|at (https?:\S+)/.exec(error.stack ?? "");
      const url = at?.[1] ?? at?.[2];
      if (!url || inSite(url)) this.add({ kind: "pageerror", status: 0, url: "", message: redactText("Uncaught " + error.name + ": " + error.message) });
    });
  }
${when(u.rules, `
  /** 이 테스트에서 나도 되는 오류를 정합니다. */
  expect(...rules: Rule[]): void { this.rules = rules; }`)}
  private add(failure: Failure): void {
${when(u.rules, `    const matched = this.rules.filter((rule) => matches(rule, failure));
    for (const rule of matched) this.met.add(rule);
    if (matched.length) return;`)}    const { failOnHardErrors, failOn4xx, failOnConsoleError } = FAIL_ON;
    const { kind, status, message } = failure;
    if (kind === "pageerror" || status >= 500 ? failOnHardErrors : kind === "http" ? failOn4xx : failOnConsoleError) this.failures.push(kind === "console" ? "console.error: " + message : message);
  }` + '\n\n' + (u.rules ? ts`
  /** 늦게 오는 응답을 0.5초 기다린 뒤 판정합니다. 필수 오류가 아직 나지 않았고 기다리는 API가 있으면 3초까지 기다립니다. */
  async verify(busy: () => boolean): Promise<void> {
    const missing = () => this.rules.filter((rule) => rule.required && !this.met.has(rule));
    const start = Date.now();
    while (Date.now() - start < (missing().length && busy() ? 3_000 : 500)) await sleep(100);
    const problems = [
      ...(this.failures.length ? ["예상하지 않은 오류 " + this.failures.length + "건: " + [...new Set(this.failures)].slice(0, 5).join(" / ")] : []),
      ...missing().map((rule) => "꼭 나야 하는 오류가 나지 않았습니다: " + [rule.kind, rule.status, rule.pattern].filter(Boolean).join(" ")),
    ];
    if (problems.length) throw new Error(${hide('problems.join("\\n")')});
  }
}` : ts`
  /** 늦게 오는 응답을 0.5초 기다린 뒤 판정합니다. */
  async verify(): Promise<void> {
    await sleep(500);
    if (this.failures.length) throw new Error(${hide('"예상하지 않은 오류 " + this.failures.length + "건: " + [...new Set(this.failures)].slice(0, 5).join(" / ")')});
  }
}`),
  ].filter((x) => x !== false).join('\n\n');
}

/** maskErrors는 오류를 모아 문구로 남기는지다. 남기지 않으면 값을 가리는 코드도 쓰지 않는다. */
const headersCode = (maskErrors: boolean) => when(maskErrors, ts`
/** 붙인 헤더의 값입니다. 사이트가 오류 문구에 되돌려 보내도 결과에 남기지 않습니다. */
const VALUES = new Set<string>();
/** 긴 값부터 가립니다. 짧은 값이 긴 값의 앞부분이면 나머지가 남기 때문입니다. */
const hideValues = (text: string) => [...VALUES].sort((a, b) => b.length - a.length).reduce((out, value) => out.split(value).join("••••••"), text);
`) + ts`
/**
 * 등록한 사이트로 가는 요청에만 인증 헤더를 붙입니다. 리다이렉트의 단계마다 주소를 확인하므로, 외부로 이어져도 값을 보내지 않습니다.
 * route.continue({ headers })나 extraHTTPHeaders로 바꾸지 마세요. 외부에도 값을 보냅니다. Chromium 계열의 브라우저에서만 동작합니다.
 */
async function sendHeaders(browser: Browser, names: Record<string, string>): Promise<() => Promise<void>> {
  const own = Object.entries(names).map(([name, env]) => ({ name, value: process.env[env] ?? "" }));
  if (!own.length) return async () => {};
${when(maskErrors, '  for (const { value } of own) for (const part of [value, value.replace(/^\\S+\\s+/, "")]) if (part.length >= 6) VALUES.add(part);')}  const isTarget = (url: string) => inSite(url) && new URL(url).protocol === new URL(BASE_URL).protocol;
  const cdp = await browser.newBrowserCDPSession();
  cdp.on("Fetch.requestPaused", async ({ requestId, networkId, request }) => {
    try {
      const { url, method, headers } = request;
      const sent = Object.entries(headers).map(([name, value]) => ({ name, value }));
      const valueOf = (name: string) => sent.find((h) => h.name.toLowerCase() === name)?.value;
      const isOwn = (h: { name: string }) => own.some((o) => o.name.toLowerCase() === h.name.toLowerCase());
      const origin = valueOf("origin");
      const from = origin && origin !== "null" ? origin : valueOf("referer");
      // 외부 화면이 보낸 요청과 CORS 확인 요청에는 붙이지 않습니다.
      const attach = networkId !== undefined && method !== "OPTIONS" && isTarget(url) && (from === undefined || isTarget(from));
      const leaked = !attach && sent.some((h) => isOwn(h) && own.some((o) => o.value === h.value));
      // 쿠키와 Referer는 빼고 넘겨야 브라우저가 리다이렉트의 단계마다 다시 정합니다.
      const rest = sent.filter((h) => !isOwn(h) && !["cookie", "referer"].includes(h.name.toLowerCase()));
      await cdp.send("Fetch.continueRequest", { requestId, ...(attach || leaked ? { headers: attach ? [...rest, ...own] : rest } : {}) });
    } catch {
      // 붙일지 정하지 못한 요청은 헤더 없이 보내지 않고 실패시킵니다.
      await cdp.send("Fetch.failRequest", { requestId, errorReason: "Failed" }).catch(() => {});
    }
  });
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
  // 브라우저가 먼저 닫혔어도 원래 실패 이유만 남깁니다.
  return () => cdp.detach().catch(() => {});
}`;
