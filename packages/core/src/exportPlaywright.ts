import { createHash } from 'node:crypto';
import type { Page } from 'playwright';
import { hasSecret, headerSecrets, shortSecrets } from './authHeaders.js';
import { contextOptions } from './browser.js';
import { fromRelativePath, isAssertion, isMutation } from './cache.js';
import { storeProblem } from './compiler.js';
import { DEFAULT_ERROR_POLICY, type ErrorPolicy } from './errorCollector.js';
import { helperCode, type Uses } from './playwrightHelpers.js';
import { redactText } from './redact.js';
import type { CachedAction, CachedLocator, CachedStep, ExpectedErrorRule, ViewportKind } from './types.js';
import { hostKey, isAllowedUrl, originKey } from './url.js';

/** 저장된 스텝을 사람이 읽고 고칠 수 있는 Playwright 테스트(`.spec.ts`)로 바꾼다. 같은 입력이면 언제나 같은 코드가 나온다. */

export interface PlaywrightSession {
  /** 이름을 바꿔도 그대로인 키. 환경 변수 이름이 겹치지 않게 하는 데만 쓰고 코드에는 넣지 않는다. */
  id: string;
  name: string;
  /** 로그인 상태가 필요한지 */
  login: boolean;
  headerNames: readonly string[];
}
export interface PlaywrightCase {
  suite: string;
  code: string;
  title: string;
  viewport: ViewportKind;
  steps: readonly CachedStep[];
  expectedErrors: readonly ExpectedErrorRule[];
  /** null이면 비로그인 */
  session: PlaywrightSession | null;
}
export interface PlaywrightExport {
  siteName: string;
  envName: string;
  baseUrl: string;
  /** 만든 시각(ms) */
  at: number;
  /** 안내 주석에 적을 파일 이름 */
  fileName: string;
  policy?: Partial<ErrorPolicy>;
  timeoutMs: number;
  cases: readonly PlaywrightCase[];
}
/** 코드에 들어가면 안 되는 값. 어디에도 저장하거나 돌려주지 않는다. */
export interface ExportSecrets { headerValues: readonly string[]; apiKeys: readonly string[] }
export interface PlaywrightCode {
  /** 내보낼 케이스가 하나도 없으면 null */
  code: string | null;
  included: PlaywrightCase[];
  excluded: { item: PlaywrightCase; reason: string }[];
}

const VIEWPORT_NAME: Record<ViewportKind, string> = { pc: 'PC', mobile: '모바일' };
const VIEWPORT_CONST: Record<ViewportKind, string> = { pc: 'PC', mobile: 'MOBILE' };

// ── 글자를 코드로 ──
const oneLine = (s: string) => s.replace(/[\s\p{Cc}]+/gu, ' ').trim();
/** 보이지 않거나 글자 순서를 바꾸는 문자, 짝이 없는 서로게이트 */
const HIDDEN = /[\p{Cf}\p{Cs}]/gu;
/** 줄바꿈으로 읽히거나, 보이지 않거나, 글자 순서를 바꿔 보이게 하는 문자는 모두 이스케이프한다. 짝이 없는 서로게이트는 JSON.stringify가 바꾼다. */
const literal = (s: string) => JSON.stringify(s).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => Array.from({ length: c.length }, (_, i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`).join(''));

/** 사용자가 적었거나 사이트에서 온 글은 반드시 lit이나 note를 거쳐 코드에 넣는다. 거친 글을 모두 모아 비밀 값을 찾는다. */
class Writer {
  readonly texts: { where: string; text: string }[] = [];
  constructor(private where: string) {}
  at(where: string): this { this.where = where; return this; }
  see(text: string): void { this.texts.push({ where: this.where, text }); }
  lit(text: string): string { this.see(text); return literal(text); }
  /** 한 줄 주석에 넣을 글. 어떤 줄바꿈 문자로도 주석을 벗어날 수 없다. */
  note(text: string): string {
    const line = oneLine(text.replace(HIDDEN, ''));
    this.see(text);
    this.see(line);
    return line;
  }
}

/** 찾은 값은 넣지 않고 어디에 있는지만 알린다. */
function secretIn({ texts }: Writer, secrets: ReadonlySet<string>): string | null {
  const found = [...new Set(texts.filter(({ text }) => redactText(text) !== text || hasSecret(text, secrets)).map((t) => t.where))];
  return found.length ? `${found.join(', ')}에 인증 헤더, API 키, 토큰으로 보이는 값이 들어 있습니다.` : null;
}

// ── 로케이터 ──
type Role = Parameters<Page['getByRole']>[0];
/** Playwright의 타입이 받는 역할. 빠지거나 없는 것이 있으면 컴파일되지 않는다. */
const ROLES = {
  alert: 1, alertdialog: 1, application: 1, article: 1, banner: 1, blockquote: 1, button: 1, caption: 1, cell: 1, checkbox: 1, code: 1, columnheader: 1, combobox: 1, complementary: 1, contentinfo: 1, definition: 1,
  deletion: 1, dialog: 1, directory: 1, document: 1, emphasis: 1, feed: 1, figure: 1, form: 1, generic: 1, grid: 1, gridcell: 1, group: 1, heading: 1, img: 1, insertion: 1, link: 1, list: 1, listbox: 1, listitem: 1, log: 1,
  main: 1, marquee: 1, math: 1, meter: 1, menu: 1, menubar: 1, menuitem: 1, menuitemcheckbox: 1, menuitemradio: 1, navigation: 1, none: 1, note: 1, option: 1, paragraph: 1, presentation: 1, progressbar: 1, radio: 1,
  radiogroup: 1, region: 1, row: 1, rowgroup: 1, rowheader: 1, scrollbar: 1, search: 1, searchbox: 1, separator: 1, slider: 1, spinbutton: 1, status: 1, strong: 1, subscript: 1, superscript: 1, switch: 1, tab: 1, table: 1,
  tablist: 1, tabpanel: 1, term: 1, textbox: 1, time: 1, timer: 1, toolbar: 1, tooltip: 1, tree: 1, treegrid: 1, treeitem: 1,
} satisfies Record<Role, 1>;

/** locator.ts의 build와 같은 요소를 찾는다. 보이는 것만 고르는 것과 순번은 헬퍼가 맡는다. */
function locator(w: Writer, page: string, l: CachedLocator): string {
  const scope = page + (l.frame ?? []).map((f) => `.frameLocator(${w.lit(f)})`).join('') + (l.within ? `.locator(${w.lit(l.within.selector)}${l.within.hasText ? `, { hasText: ${w.lit(l.within.hasText)} }` : ''})` : '');
  const by: Record<CachedLocator['by'], () => string> = {
    role: () => `getByRole(${w.lit(l.value)}${Object.hasOwn(ROLES, l.value) ? '' : ' as "button"'}${l.name === undefined ? '' : `, { name: ${w.lit(l.name)}, exact: true }`})`,
    label: () => `getByLabel(${w.lit(l.value)}, { exact: true })`,
    placeholder: () => `getByPlaceholder(${w.lit(l.value)}, { exact: true })`,
    text: () => `getByText(${w.lit(l.value)}, { exact: true })`,
    testId: () => `getByTestId(${w.lit(l.value)})`,
    css: () => `locator(${w.lit(l.value)}${l.hasText ? `, { hasText: ${w.lit(l.hasText)} }` : ''})`,
  };
  return `${scope}.${by[l.by]()}`;
}
const nthOf = (l: CachedLocator | undefined) => (l?.nth === undefined ? '' : `, { nth: ${l.nth}, of: ${l.count} }`);

// ── 스텝 ──
/** 동작마다 코드로 바꾸는 방법. 새 동작이 늘면 여기에 적을 때까지 컴파일되지 않는다. */
const STEP: Record<CachedAction, (w: Writer, s: CachedStep) => string> = {
  goto: (w, s) => `await app.goto(${path(w, s)});`,
  click: (w, s) => `await app.click(${target(w, s)}${nthOf(s.locator)});`,
  fill: (w, s) => `await app.fill(${target(w, s)}, ${w.lit(s.value!)}${nthOf(s.locator)});`,
  select: (w, s) => `await app.select(${target(w, s)}, ${w.lit(s.value!)}${nthOf(s.locator)});`,
  press: (w, s) => `await app.press(${w.lit(s.value!)}${s.locator ? `, ${target(w, s)}${nthOf(s.locator)}` : ''});`,
  reload: () => 'await app.reload();',
  go_back: () => 'await app.goBack();',
  scroll: (_w, s) => `await app.scroll("${s.value === 'down' ? 'down' : 'up'}");`,
  wait: (_w, s) => `await app.wait(${Math.min(5, Math.max(0.1, Number(s.value) || 1))});`,
  set_dialog: (w, s) => `await app.answerDialogs(${s.value === 'accept'}${s.promptText === undefined ? '' : `, ${w.lit(s.promptText)}`});`,
  assert_text_visible: (w, s) => `await app.check(${check(w, s)});`,
  assert_text_hidden: (w, s) => `await app.check(${check(w, s)});`,
  assert_visible: (w, s) => `await app.check(${check(w, s)});`,
  assert_url: (w, s) => `await app.check(${check(w, s)});`,
};
const path = (w: Writer, s: CachedStep) => `${w.lit(s.relativePath!)}${s.relativeTo === 'host' ? ', "host"' : ''}`;
const target = (w: Writer, s: CachedStep) => locator(w, 'app.page', s.locator!);
function check(w: Writer, s: CachedStep): string {
  if (s.action === 'assert_url') return `urlIs(${path(w, s)})`;
  if (s.action === 'assert_visible') return `shows((page) => ${locator(w, 'page', s.locator!)}${nthOf(s.locator)})`;
  return `${s.action === 'assert_text_visible' ? 'sees' : 'hides'}(${w.lit(s.value!)})`;
}

/** 화면을 처음 바꾸는 스텝. cachedRunner.ts와 같은 기준이다. */
const firstChange = (steps: readonly CachedStep[]) => steps.findIndex((s, i) => i > 0 && isMutation(s.action));
const resultsOf = (steps: readonly CachedStep[]) => { const at = firstChange(steps); return at < 0 ? [] : steps.slice(at + 1).filter((s) => isAssertion(s.action)); };

function ruleCode(w: Writer, r: ExpectedErrorRule): string {
  return `{ ${[`kind: "${r.kind}"`, ...(r.status === undefined ? [] : [`status: ${JSON.stringify(r.status)}`]), ...(r.pattern ? [`pattern: ${w.lit(r.pattern)}`] : []), ...(r.required ? ['required: true'] : [])].join(', ')} }`;
}

function testCode(w: Writer, c: PlaywrightCase, title: string): string[] {
  const out: string[] = [];
  if (c.expectedErrors.length) {
    w.at('예상 오류');
    const rules = c.expectedErrors.map((r) => ruleCode(w, r));
    out.push(...(rules.length === 1 ? [`app.errors.expect(${rules[0]});`] : ['app.errors.expect(', ...rules.map((r) => `  ${r},`), ');']));
  }
  w.at('저장된 스텝');
  const first = firstChange(c.steps);
  c.steps.forEach((s, i) => {
    if (i === first) {
      const results = resultsOf(c.steps).map((r) => check(w, r));
      if (results.length === 1) out.push(`app.expectChange(${results[0]});`);
      else if (results.length) out.push('app.expectChange(', ...results.map((r) => `  ${r},`), ');');
    }
    out.push(`// ${i + 1}. ${w.note(s.intent)}`, STEP[s.action](w, s));
  });
  return [`test(${title}, async ({ app }) => {`, ...out.map((l) => `  ${l}`), '});'];
}

// ── 환경 변수 ──
const ascii = (s: string) => s.normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24).toUpperCase();
/**
 * 읽을 수 있는 이름 뒤에 짧은 해시를 붙인다. 한글 이름도 비지 않고, `X-Api_Key`와 `X-Api-Key`나 같은 이름을 쓰는 다른 사이트와도 겹치지 않는다.
 * 겹치면 한 사이트의 토큰을 다른 사이트에 보내게 된다. 한 케이스만 내보내도, 전부 내보내도 이름은 같다.
 */
function envVar(prefix: string, readable: string[], identity: string[]): string {
  const hash = createHash('sha256').update(JSON.stringify([prefix, ...identity])).digest('hex').slice(0, 8).toUpperCase();
  return [prefix, ...readable.map(ascii).filter(Boolean), hash].join('_');
}
interface SessionCode { constant: string; variables: { name: string; note: string }[]; code: string }
function sessionCode(w: Writer, s: PlaywrightSession, index: number, baseUrl: string): SessionCode {
  w.at('세션 이름');
  const site = originKey(baseUrl);
  const login = s.login ? envVar('QA_STORAGE_STATE', [s.name], [site, s.id]) : null;
  const name = w.lit(s.name);
  const label = w.note(s.name);
  w.at('인증 헤더 이름');
  const headers = s.headerNames.map((h) => ({ header: w.lit(h), shown: w.note(h), name: envVar('QA_HEADER', [h, s.name], [site, s.id, h.toLowerCase()]) }));
  const constant = `SESSION_${index + 1}`;
  return {
    constant,
    variables: [
      ...(login ? [{ name: login, note: `'${label}' 세션의 로그인 상태(storageState JSON) 파일 경로` }] : []),
      ...headers.map((h) => ({ name: h.name, note: `'${label}' 세션의 ${h.shown} 헤더 값` })),
    ],
    code: [
      `const ${constant}: Session = {`, `  name: ${name},`, ...(login ? [`  storageState: "${login}",`] : []),
      ...(headers.length ? ['  headers: {', ...headers.map((h) => `    ${h.header}: "${h.name}",`), '  },'] : []), '};',
    ].join('\n'),
  };
}

// ── 파일 ──
/** 파일 이름에 쓸 수 있는 글자만 남긴다. `qa-`로 시작하므로 Windows의 예약 이름(con, nul 등)이 될 수 없다. */
export function playwrightFileName(...parts: string[]): string {
  const safe = (s: string) => [...s.normalize('NFC').replace(/[^\p{L}\p{N}\p{M}]+/gu, '-')].slice(0, 40).join('').replace(/^-+|-+$/g, '');
  return `${['qa', ...parts.map(safe).filter(Boolean)].join('-')}.spec.ts`;
}

/** 쓸 수 없는 스텝이 있으면 그 이유 */
function stepProblem(steps: readonly CachedStep[], baseUrl: string, secrets: ReadonlySet<string>, short: ReadonlySet<string>): string | null {
  const stored = storeProblem(steps, secrets);
  if (stored) return stored;
  // 짧은 값은 흔한 글자와 구분할 수 없으므로, 입력한 값 전체가 같을 때만 비밀 값으로 본다.
  if (steps.some((s) => [s.value, s.promptText].some((v) => v !== undefined && short.has(v.trim())))) return '입력값이 6자보다 짧은 인증 헤더 값과 같습니다.';
  const outside = steps.some((s) => { try { return s.relativePath !== undefined && !isAllowedUrl(fromRelativePath(s, baseUrl), [hostKey(baseUrl)]); } catch { return true; } });
  return outside ? '등록된 사이트 밖의 주소가 있습니다.' : null;
}

/** 사이트와 환경의 이름처럼 모든 케이스가 함께 쓰는 글에 비밀 값이 있으면 던진다. 케이스에 있으면 그 케이스만 뺀다. */
export function exportPlaywright(input: PlaywrightExport, hidden: ExportSecrets): PlaywrightCode {
  const all = [...hidden.headerValues, ...hidden.apiKeys];
  const secrets: ReadonlySet<string> = new Set(headerSecrets(all));
  const short: ReadonlySet<string> = new Set(shortSecrets(all));
  const { baseUrl } = input;

  const head = new Writer('사이트 이름');
  const site = head.note(input.siteName);
  const env = head.at('환경 이름').note(input.envName);
  const base = head.at('환경 주소').lit(baseUrl);
  const file = head.at('파일 이름').note(input.fileName);
  const shared = secretIn(head, secrets);
  if (shared) throw new Error(`${shared} 코드에 그대로 들어가므로 내보내지 않았습니다. 그 부분을 고친 뒤 다시 시도해 주세요.`);

  // 제목이 같은 테스트가 있으면 Playwright가 파일 전체를 거부한다.
  const titles = new Set<string>();
  const uniqueTitle = (c: PlaywrightCase) => {
    const title = `[${oneLine(c.code)} · ${VIEWPORT_NAME[c.viewport]}] ${oneLine(c.title)}`.trim();
    let name = title;
    for (let n = 2; titles.has(name); n++) name = `${title} (${n})`;
    titles.add(name);
    return name;
  };
  const sessions = new Map<string, SessionCode>();
  const included: PlaywrightCase[] = [];
  const excluded: PlaywrightCode['excluded'] = [];
  const suites = new Map<string, Map<string, { name: string; use: string; tests: string[][] }>>();
  for (const c of input.cases) {
    const w = new Writer('그룹 이름');
    const suite = w.lit(oneLine(c.suite) || '이름 없는 그룹');
    w.see(c.suite);
    const known = c.session && sessions.get(c.session.id);
    const session = c.session && (known ?? sessionCode(w, c.session, sessions.size, baseUrl));
    const group = w.at('세션 이름').lit([VIEWPORT_NAME[c.viewport], ...(c.session ? [oneLine(c.session.name)] : [])].join(' · '));
    w.at('케이스 코드나 제목').see(c.code);
    w.see(c.title);
    const problem = stepProblem(c.steps, baseUrl, secrets, short) ?? secretIn(w, secrets);
    const title = problem ? '' : w.lit(uniqueTitle(c));
    const test = problem ? [] : testCode(w, c, title);
    const reason = problem ?? secretIn(w, secrets);
    if (reason) {
      excluded.push({ item: c, reason });
      continue;
    }
    if (c.session && session) sessions.set(c.session.id, session);
    included.push(c);
    const groups = suites.get(suite) ?? suites.set(suite, new Map()).get(suite)!;
    const key = `${c.viewport} ${c.session?.id ?? ''}`;
    const use = `test.use({ ...${VIEWPORT_CONST[c.viewport]}${session ? `, session: ${session.constant}` : ''} });`;
    (groups.get(key) ?? groups.set(key, { name: group, use, tests: [] }).get(key)!).tests.push(test);
  }
  if (!included.length) return { code: null, included, excluded };

  const steps = included.flatMap((c) => c.steps);
  const rules = included.flatMap((c) => c.expectedErrors);
  const policy = { ...DEFAULT_ERROR_POLICY, ...input.policy };
  const locators = steps.flatMap((s) => s.locator ?? []);
  const used = [...sessions.values()];
  const uses: Uses = {
    actions: new Set(steps.map((s) => s.action)), nth: locators.some((l) => l.nth !== undefined), pressTarget: steps.some((s) => s.action === 'press' && s.locator), fromHost: steps.some((s) => s.relativeTo === 'host'),
    results: included.some((c) => resultsOf(c.steps).length > 0), errors: rules.length > 0 || policy.failOnHardErrors || policy.failOn4xx || policy.failOnConsoleError,
    rules: rules.length > 0, httpPattern: rules.some((r) => r.kind === 'http' && r.pattern), textPattern: rules.some((r) => r.kind !== 'http' && r.pattern),
    sessions: used.length > 0, headers: included.some((c) => c.session?.headerNames.length),
  };
  const helpers = helperCode(uses);
  const types = ['Browser', 'BrowserContext', 'Locator', 'Page', 'Request'].filter((t) => new RegExp(`(?<![\\w".])${t}(?![\\w"(])`).test(helpers.replace(/^\s*(\/\/|\/?\*).*$/gm, '')));
  const kinds = (['pc', 'mobile'] as const).filter((v) => included.some((c) => c.viewport === v));

  const code = [
    [
      '// QA Pilot이 저장된 스텝으로 만든 Playwright 테스트입니다.',
      `// 사이트: ${site}`, `// 환경: ${env}`, `// 만든 시각: ${new Date(input.at).toISOString()}`, '//',
      '// 실행하려면 @playwright/test 1.51 이상과 Chrome 또는 Chromium이 필요합니다.',
      `//   npx playwright test ${file}`,
      '// 다른 주소에서 실행하려면 환경 변수 BASE_URL을 정하세요.',
      `//   macOS, Linux: BASE_URL=https://staging.example.com npx playwright test ${file}`,
      `//   PowerShell: $env:BASE_URL="https://staging.example.com"; npx playwright test ${file}`,
      ...(used.length ? ['//', '// 필요한 환경 변수입니다. 값을 이 파일에 적거나 저장소에 올리지 마세요.', ...used.flatMap((s) => s.variables.map((v) => `//   ${v.name}: ${v.note}`))] : []),
      ...(uses.headers ? ['// 헤더는 BASE_URL의 사이트로 보냅니다. BASE_URL을 바꾸면 그 주소에 맞는 값을 넣으세요.'] : []),
    ].join('\n'),
    `import { expect, test as base${types.map((t) => `, type ${t}`).join('')} } from "@playwright/test";`,
    [
      `const BASE_URL = process.env.BASE_URL ?? ${base};`,
      ...(uses.errors ? ['/** 등록한 사이트에서 이런 오류가 나면 실패합니다. */', `const FAIL_ON = { failOnHardErrors: ${policy.failOnHardErrors}, failOn4xx: ${policy.failOn4xx}, failOnConsoleError: ${policy.failOnConsoleError} };`] : []),
      ...kinds.map((v) => { const { viewport, isMobile = false, hasTouch = false, deviceScaleFactor = 1 } = contextOptions(v); return `const ${VIEWPORT_CONST[v]} = { viewport: { width: ${viewport!.width}, height: ${viewport!.height} }, isMobile: ${isMobile}, hasTouch: ${hasTouch}, deviceScaleFactor: ${deviceScaleFactor} };`; }),
    ].join('\n'),
    helpers,
    ...used.map((s) => s.code),
    [
      `test.describe.configure({ mode: "default", retries: 0, timeout: ${input.timeoutMs} });`,
      'test.use({',
      `  locale: "${contextOptions('pc').locale}",`, '  acceptDownloads: false,', '  serviceWorkers: "block",', '  actionTimeout: 8_000,',
      ...(locators.some((l) => l.by === 'testId') ? ['  testIdAttribute: "data-testid",'] : []),
      ...(uses.sessions ? [] : ['  storageState: { cookies: [], origins: [] },']),
      '});',
    ].join('\n'),
    ...[...suites].map(([name, groups]) => {
      const list = [...groups.values()];
      const inner = (g: (typeof list)[number]) => [g.use, ...g.tests.flatMap((t) => ['', ...t])];
      const block = (title: string, lines: string[]) => [`test.describe(${title}, () => {`, ...lines.map((l) => (l ? `  ${l}` : l)), '});'];
      return block(name, list.length === 1 ? inner(list[0]!) : list.flatMap((g, i) => [...(i ? [''] : []), ...block(g.name, inner(g))])).join('\n');
    }),
  ].join('\n\n');
  return { code: `${code}\n`, included, excluded };
}
