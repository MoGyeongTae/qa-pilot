import type { ElementHandle, Frame, FrameLocator, Locator, Page } from 'playwright';
import { sleep } from './abort.js';
import type { CachedLocator } from './types.js';

type Scope = Page | FrameLocator;

/** 저장된 로케이터를 Playwright 로케이터로 바꾼다. 순번은 적용하지 않는다. */
function build(page: Page, l: CachedLocator): Locator {
  let scope: Scope = page;
  for (const f of l.frame ?? []) scope = scope.frameLocator(f);
  const root: Scope | Locator = l.within ? scope.locator(l.within.selector, l.within.hasText ? { hasText: l.within.hasText } : {}) : scope;
  const found = {
    role: () => root.getByRole(l.value as Parameters<Page['getByRole']>[0], l.name === undefined ? {} : { name: l.name, exact: true }),
    label: () => root.getByLabel(l.value, { exact: true }),
    placeholder: () => root.getByPlaceholder(l.value, { exact: true }),
    text: () => root.getByText(l.value, { exact: true }),
    testId: () => root.getByTestId(l.value),
    css: () => root.locator(l.value, l.hasText ? { hasText: l.hasText } : {}),
  }[l.by]();
  return found.filter({ visible: true });
}

export function describeLocator(l: CachedLocator): string {
  const own = l.by === 'role' ? `${l.value}${l.name === undefined ? '' : ` "${l.name}"`}` : `${l.by}="${l.value}"`;
  return [
    ...(l.frame ?? []).map((f) => `iframe(${f})`),
    ...(l.within ? [`${l.within.selector}${l.within.hasText ? `("${l.within.hasText}")` : ''}`] : []),
    own + (l.nth === undefined ? '' : ` (${l.count}개 중 ${l.nth + 1}번째)`),
  ].join(' > ');
}

/** 기다려도 요소가 없거나 하나로 정해지지 않았다. 찾은 요소의 조작이 실패한 것과 구분한다. */
export class LocatorMissError extends Error {}

/** 정확히 하나로 정해질 때까지 기다린다. 끝까지 없거나 모호하면 던진다. */
export async function resolveLocator(page: Page, l: CachedLocator, timeoutMs: number, signal: AbortSignal): Promise<Locator> {
  const all = build(page, l);
  const want = l.count ?? 1;
  const end = Date.now() + timeoutMs;
  for (;;) {
    const n = await all.count().catch(() => 0); // 이동 중에는 셀 수 없다
    if (n === want) return l.nth === undefined ? all : all.nth(l.nth);
    if (Date.now() >= end) {
      if (n === 0) throw new LocatorMissError(`요소를 찾지 못했습니다: ${describeLocator(l)}`);
      throw new LocatorMissError(`요소를 하나로 특정할 수 없습니다: ${describeLocator(l)} — 저장할 때 ${want}개, 지금 ${n}개`);
    }
    await sleep(100, signal);
  }
}

/** 기다리지 않고 지금 저장할 때와 같은 개수로 찾아지는지만 본다. */
export async function locatorMatchesNow(page: Page, l: CachedLocator): Promise<boolean> {
  return (await build(page, l).count().catch(() => -1)) === (l.count ?? 1);
}

/** 화면에 보이는 문구가 있는지 iframe까지 확인한다. */
export async function textVisible(page: Page, text: string): Promise<boolean> {
  for (const frame of page.frames()) {
    if (await frame.getByText(text).filter({ visible: true }).count().catch(() => 0)) return true;
  }
  return false;
}

interface Facts { label: string; placeholder: string; testId: string; text: string; css: string[]; areas: { selector: string; hasText?: string }[] }

/**
 * 요소 하나를 다시 찾을 수 있는 로케이터를 만든다. 확인되는 것이 없으면 null.
 * marker는 AI용 스냅샷에서 이 요소의 줄을 찾는 표시(`[ref=e12]`, `[active]`)다.
 */
export async function captureLocator(page: Page, target: Locator, marker: string): Promise<CachedLocator | null> {
  const handle = (await target.elementHandle({ timeout: 2000 })) as ElementHandle<Element> | null;
  if (!handle) return null;
  try {
    const frame = await framePath(handle);
    if (!frame) return null;
    const facts = await handle.evaluate(collectFacts);
    // 기본 모드의 ariaSnapshot은 AI가 들고 있는 ref를 모두 무효로 만든다. ref가 유지되는 ai 모드만 쓴다.
    const snapshot = await page.ariaSnapshot({ mode: 'ai', timeout: 5000 }).catch(() => '');
    const aria = parseAria(snapshot.split('\n').findLast((l) => l.includes(marker)) ?? '');
    const at = frame.length ? { frame } : {};
    const semantic: CachedLocator[] = [
      ...(aria?.name ? [{ by: 'role' as const, value: aria.role, name: aria.name }] : []),
      ...(facts.label ? [{ by: 'label' as const, value: facts.label }] : []),
      ...(facts.placeholder ? [{ by: 'placeholder' as const, value: facts.placeholder }] : []),
      ...(facts.text ? [{ by: 'text' as const, value: facts.text }] : []),
      ...(facts.testId ? [{ by: 'testId' as const, value: facts.testId }] : []),
      ...(aria && !aria.name ? [{ by: 'role' as const, value: aria.role }] : []),
    ].map((l) => ({ ...l, ...at }));

    /** 후보가 찾은 요소 중 실제 조작 대상의 위치. */
    const locate = (l: CachedLocator) => build(page, l).evaluateAll((els, t) => ({ count: els.length, nth: els.indexOf(t as never) }), handle).catch(() => ({ count: 0, nth: -1 }));
    const repeated: (CachedLocator & { nth: number; count: number })[] = [];
    for (const l of semantic) {
      const { count, nth } = await locate(l);
      if (nth < 0) continue;
      if (count === 1) return l;
      repeated.push({ ...l, nth, count });
    }
    for (const { nth: _n, count: _c, ...l } of repeated.slice(0, 2)) {
      for (const within of facts.areas) {
        const scoped = { ...l, within };
        const { count, nth } = await locate(scoped);
        if (count === 1 && nth === 0) return scoped;
      }
    }
    if (repeated[0]) return repeated[0];
    for (const value of facts.css) {
      const l: CachedLocator = { by: 'css', value, ...(facts.text ? { hasText: facts.text } : {}), ...at };
      const { count, nth } = await locate(l);
      if (count === 1 && nth === 0) return l;
    }
    return null;
  } finally {
    await handle.dispose().catch(() => {});
  }
}

/** `- button "저장" [disabled]` 줄에서 역할과 이름을 읽는다. 잘못 읽어도 뒤에서 실제 요소와 대조한다. */
export function parseAria(snapshot: string): { role: string; name: string } | null {
  let line = /^\s*- (.*)$/m.exec(snapshot)?.[1] ?? '';
  if (line.startsWith("'")) line = line.slice(1).replace(/''/g, "'");
  const m = /^([a-z]+)(?: ("(?:[^"\\]|\\.)*"))?/.exec(line);
  if (!m || m[1] === 'text' || m[1] === 'generic') return null;
  try {
    return { role: m[1]!, name: m[2] ? (JSON.parse(m[2]) as string) : '' };
  } catch {
    return { role: m[1]!, name: '' };
  }
}

/** 최상위 문서에서 요소가 있는 iframe까지의 선택자. 하나로 정해지지 않으면 null. */
async function framePath(handle: ElementHandle<Element>): Promise<string[] | null> {
  const path: string[] = [];
  let frame: Frame | null = await handle.ownerFrame();
  for (let parent = frame?.parentFrame(); frame && parent; frame = parent, parent = frame.parentFrame()) {
    const owner = await frame.frameElement();
    const { css } = await owner.evaluate(collectFacts as (el: Node) => Facts);
    let found = '';
    for (const c of css) if (!found && (await parent.locator(c).count()) === 1) found = c;
    if (!found) return null;
    path.unshift(found);
  }
  return path;
}

/** 페이지 안에서 실행된다. 바깥 변수를 쓰면 안 된다. */
function collectFacts(node: Node): Facts {
  const el = node as HTMLElement;
  const attr = (n: string) => el.getAttribute(n)?.trim() ?? '';
  const oneLine = (s: string | null | undefined) => (s ?? '').replace(/[ \t\u00a0]+/g, ' ').trim();
  const short = (s: string) => (s && s.length <= 80 && !s.includes('\n') ? s : '');
  const text = short(oneLine(el.innerText));
  const labels = (el as HTMLInputElement).labels;
  const quote = (s: string) => JSON.stringify(s);
  // 빌드나 렌더링마다 바뀌는 id는 쓰지 않는다.
  const stable = (s: string) => !!s && !/\d{3,}|^:|radix|headless|[0-9a-f]{8}/i.test(s);

  const areas: Facts['areas'] = [];
  for (let p = el.parentElement; p && p !== document.body && areas.length < 12; p = p.parentElement) {
    const tag = p.tagName.toLowerCase();
    const role = p.getAttribute('role');
    if (!role && !['li', 'tr', 'article', 'section', 'dialog', 'form', 'fieldset', 'nav', 'main', 'header', 'footer', 'aside', 'table', 'ul', 'ol'].includes(tag)) continue;
    const selector = role ? `[role=${quote(role)}]` : tag;
    if (['nav', 'main', 'header', 'footer', 'aside', 'form', 'dialog'].includes(tag) || role === 'dialog') areas.push({ selector });
    for (const l of p.innerText.split(/[\n\t]/).map(oneLine).filter((x) => x.length >= 2 && x.length <= 80 && x !== text).slice(0, 3)) areas.push({ selector, hasText: l });
  }

  const css: string[] = [];
  const tag = el.tagName.toLowerCase();
  if (stable(el.id)) css.push(`#${CSS.escape(el.id)}`);
  if (stable(attr('name'))) css.push(`${tag}[name=${quote(attr('name'))}]`);
  if (tag === 'iframe' && attr('title')) css.push(`iframe[title=${quote(attr('title'))}]`);
  const path: string[] = [];
  for (let e: Element | null = el; e && e !== document.documentElement; e = e.parentElement) {
    const same = e.parentElement ? [...e.parentElement.children].filter((x) => x.tagName === e!.tagName) : [];
    path.unshift(e.tagName.toLowerCase() + (same.length > 1 ? `:nth-of-type(${same.indexOf(e) + 1})` : ''));
  }
  css.push(path.join(' > '));

  return { label: short(oneLine(attr('aria-label') || labels?.[0]?.innerText)), placeholder: attr('placeholder'), testId: attr('data-testid'), text, css, areas };
}

/** 비밀번호·인증번호·카드번호처럼 저장하면 안 되는 입력란인지 본다. */
export function isSensitiveField(target: Locator | ElementHandle<Element>): Promise<boolean> {
  const inPage = (el: Node) => {
    const i = el as HTMLInputElement;
    const a = (n: string) => i.getAttribute(n) ?? '';
    if (a('type').toLowerCase() === 'password' || /password|one-time-code|cc-(number|csc|exp)/i.test(a('autocomplete'))) return true;
    const root = i.getRootNode() as Document | ShadowRoot;
    const named = a('aria-labelledby').split(/\s+/).filter(Boolean).map((id) => root.getElementById?.(id));
    const words = [a('name'), a('id'), a('placeholder'), a('aria-label'), ...[...named, ...Array.from(i.labels ?? [])].map((l) => l?.textContent ?? '')].join(' ');
    return /passw|passcode|passwd|(^|[^a-z])(pwd?|otp|cv[cv])([^a-z]|$)|secret|token|api[-_ ]?key|card[-_ ]?(number|no\b)|비밀번호|패스워드|인증 ?번호|카드 ?번호/i.test(words);
  };
  return 'normalize' in target ? target.evaluate(inPage) : target.evaluate(inPage);
}

/** 키보드 입력을 받는 요소가 민감한 입력란인지 본다. iframe과 shadow DOM 안까지 따라가고, 알 수 없으면 그렇다고 본다. */
export async function isFocusSensitive(page: Page): Promise<boolean> {
  try {
    for (let frame = page.mainFrame(); ; ) {
      const found = await frame.evaluateHandle(() => {
        let e = document.activeElement;
        while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement;
        return e;
      });
      const focused = found.asElement();
      if (!focused) return false;
      const kind = await focused.evaluate((e) => (/^I?FRAME$/.test(e.tagName) ? 'frame' : e.tagName.includes('-') && !e.shadowRoot ? 'closed' : 'field'));
      if (kind === 'closed') return true; // 안쪽을 볼 수 없는 사용자 정의 요소
      if (kind === 'field') return await isSensitiveField(focused);
      const inner = await focused.contentFrame();
      if (!inner) return true;
      frame = inner;
    }
  } catch {
    return true;
  }
}
