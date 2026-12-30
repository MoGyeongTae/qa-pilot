import type { BrowserContext, Page } from 'playwright';
import { withAbort } from './abort.js';
import { contextOptions, guardNavigation, launchBrowser, newContext, settle } from './browser.js';
import type { StorageState } from './storageState.js';
import type { ViewportKind } from './types.js';
import { hostKey, isAllowedUrl, normalizeUrl, passesPathFilter, toUrlPattern, UrlDeduper } from './url.js';

export interface CrawlOptions {
  url: string;
  maxDepth?: number;
  maxPages?: number;
  include?: string[];
  exclude?: string[];
  viewport?: ViewportKind;
  /** 메모리의 로그인 상태. 있으면 storageStatePath보다 먼저 쓴다. */
  storageState?: StorageState;
  storageStatePath?: string;
  signal?: AbortSignal;
  onProgress?: (p: { visited: number; queued: number; maxPages: number; path: string }) => void;
}

export interface PageMap {
  /** URL 패턴 */
  p: string;
  /** 제목 */
  t: string;
  /** 버튼 이름 */
  b?: string[];
  /** 입력: "이름:타입" (필수는 `*`) */
  i?: string[];
  /** 링크: "이름→패턴" */
  l?: string[];
}
/** LLM에 보내는 초압축 인터랙션 JSON. */
export interface InteractionMap {
  site: string;
  base: string;
  /** 모든 페이지에 공통으로 나오는 버튼·링크 (내비게이션 등) */
  common?: { b?: string[]; l?: string[] };
  pages: PageMap[];
  /** "GET /api/items/:id" */
  api: string[];
}
export interface CrawlResult {
  title: string;
  origin: string;
  finalUrl: string;
  favicon: string | null;
  map: InteractionMap;
  stats: { pages: number; duplicatesSkipped: number; failed: { path: string; reason: string }[]; mapChars: number };
}

/** 링크를 여는 것만으로 상태가 바뀔 수 있는 경로는 방문하지 않는다. */
const UNSAFE_PATH = /(^|[/_-])(log-?out|sign-?out|delete|remove|destroy|unsubscribe|withdraw|cancel)([/_.-]|$)/i;
const NON_PAGE = /\.(pdf|zip|png|jpe?g|gif|svg|webp|ico|mp4|mp3|csv|xlsx?|docx?|pptx?|exe|dmg|apk|xml|json|txt|css|js)$/i;

interface RawPage {
  title: string;
  buttons: string[];
  inputs: string[];
  links: { text: string; href: string }[];
}

/** 브라우저 안에서 실행된다. DOM을 읽기만 하고, 입력된 값은 가져오지 않는다. */
function extractInteractions(): RawPage {
  const clean = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
  };
  const nameOf = (el: Element) => {
    const by = el.getAttribute('aria-labelledby');
    const labelled = by ? by.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ') : '';
    const labels = (el as HTMLInputElement).labels;
    return (
      clean(el.getAttribute('aria-label')) || clean(labelled) || clean(labels?.[0]?.textContent) ||
      clean((el as HTMLElement).innerText) || clean(el.getAttribute('placeholder')) || clean(el.getAttribute('title')) ||
      clean(el.querySelector('img[alt]')?.getAttribute('alt')) || clean(el.getAttribute('name')) || clean(el.id)
    );
  };
  const buttons: string[] = [];
  document.querySelectorAll('button,[role=button],[role=tab],[role=menuitem],[role=switch],input[type=submit],input[type=button],summary').forEach((el) => {
    if (!visible(el)) return;
    const input = el instanceof HTMLInputElement;
    const name = (input ? clean(el.getAttribute('value')) : '') || nameOf(el);
    if (name) buttons.push(name);
  });
  const inputs: string[] = [];
  document.querySelectorAll('input,select,textarea,[contenteditable=true]').forEach((el) => {
    const type = el instanceof HTMLInputElement ? el.type : el.tagName.toLowerCase();
    if (['hidden', 'submit', 'button', 'image', 'reset'].includes(type) || !visible(el)) return;
    const required = (el as HTMLInputElement).required ? '*' : '';
    inputs.push(`${nameOf(el) || '(이름 없음)'}:${type}${required}`);
  });
  const links: { text: string; href: string }[] = [];
  document.querySelectorAll('a[href]').forEach((el) => {
    const a = el as HTMLAnchorElement;
    if (a.hasAttribute('download')) return;
    links.push({ text: nameOf(a), href: a.href });
  });
  return { title: clean(document.title).slice(0, 80), buttons, inputs, links };
}

const uniq = (xs: string[], max: number) => [...new Set(xs)].slice(0, max);

async function readFavicon(page: Page, context: BrowserContext): Promise<string | null> {
  try {
    const href = await page.evaluate(() => {
      const icon = document.querySelector<HTMLLinkElement>('link[rel~="icon"],link[rel="apple-touch-icon"]');
      return icon?.href ?? new URL('/favicon.ico', location.href).href;
    });
    if (/^data:image\//.test(href)) return href.length < 100_000 ? href : null;
    if (!/^https?:/.test(href)) return null;
    const res = await context.request.get(href, { timeout: 5000, maxRedirects: 3 });
    const type = (res.headers()['content-type'] ?? '').split(';')[0]!.trim();
    if (!res.ok() || !/^image\/[\w.+-]+$/.test(type)) return null;
    const body = await res.body();
    return body.length > 0 && body.length <= 64 * 1024 ? `data:${type};base64,${body.toString('base64')}` : null;
  } catch {
    return null;
  }
}

/** 등록할 사이트를 GET 이동만으로 훑어 구조를 수집한다. 클릭·입력·제출을 하지 않으며 LLM을 호출하지 않는다. */
export async function crawlSite(options: CrawlOptions): Promise<CrawlResult> {
  const { signal, maxDepth = 2, maxPages = 20, include, exclude } = options;
  const start = normalizeUrl(options.url);
  if (!start) throw new Error('올바른 URL이 아닙니다.');
  const allowed = [hostKey(start)];
  const browser = await withAbort(launchBrowser({ headless: true }), signal);
  const close = () => void browser.close().catch(() => {});
  signal?.addEventListener('abort', close, { once: true });
  try {
    const context = await newContext(browser, contextOptions(options.viewport ?? 'pc', options.storageState ?? options.storageStatePath));
    await guardNavigation(context, allowed);
    const apis = new Set<string>();
    context.on('request', (r) => {
      if (r.resourceType() !== 'xhr' && r.resourceType() !== 'fetch') return;
      const url = r.url();
      if (!/^https?:/.test(url)) return;
      const own = isAllowedUrl(url, allowed);
      apis.add(`${r.method()} ${own ? '' : new URL(url).host}${toUrlPattern(url)}`);
    });
    const page = await context.newPage();
    page.on('dialog', (d) => void d.dismiss().catch(() => {}));

    const dedupe = new UrlDeduper();
    dedupe.accept(start);
    const queue: { url: string; depth: number }[] = [{ url: start, depth: 0 }];
    const raw: { pattern: string; data: RawPage }[] = [];
    const failed: { path: string; reason: string }[] = [];
    let title = '';
    let favicon: string | null = null;
    let finalUrl = start;

    while (queue.length && raw.length < maxPages) {
      const { url, depth } = queue.shift()!;
      const path = toUrlPattern(url);
      options.onProgress?.({ visited: raw.length, queued: queue.length, maxPages, path });
      const isFirst = raw.length === 0 && url === start;
      try {
        const response = await withAbort(page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 }), signal);
        await withAbort(settle(page), signal);
        if (!isAllowedUrl(page.url(), allowed)) throw new Error('등록 도메인 밖으로 이동되어 제외했습니다.');
        const type = response?.headers()['content-type'] ?? 'text/html';
        if (!/html/.test(type)) throw new Error('HTML 문서가 아닙니다.');
        const status = response?.status() ?? 200;
        if (status >= 400) throw new Error(`HTTP ${status}`);
        const data = await withAbort(page.evaluate(extractInteractions), signal);
        const landed = normalizeUrl(page.url()) ?? url;
        if (isFirst) {
          title = data.title;
          finalUrl = landed;
          favicon = await withAbort(readFavicon(page, context), signal);
        }
        const pattern = toUrlPattern(landed);
        if (pattern !== path) dedupe.accept(landed);
        if (raw.some((r) => r.pattern === pattern)) continue;
        raw.push({ pattern, data });
        if (depth >= maxDepth) continue;
        for (const link of data.links) {
          const next = normalizeUrl(link.href);
          if (!next || !isAllowedUrl(next, allowed)) continue;
          const u = new URL(next);
          const route = u.pathname + u.hash;
          if (UNSAFE_PATH.test(route + u.search) || NON_PAGE.test(u.pathname)) continue;
          if (!passesPathFilter(u.pathname, include, exclude) || !dedupe.accept(next)) continue;
          queue.push({ url: next, depth: depth + 1 });
        }
      } catch (e) {
        if (signal?.aborted) throw e;
        const reason = (e as Error).message.split('\n')[0]!;
        if (isFirst) throw new Error(`사이트를 열지 못했습니다: ${reason}`);
        failed.push({ path, reason });
      }
    }

    const origin = new URL(finalUrl).origin;
    const map = compressMap(title || new URL(start).host, origin, raw, [...apis], allowed);
    return {
      title: title || new URL(start).host,
      origin,
      finalUrl,
      favicon,
      map,
      stats: { pages: raw.length, duplicatesSkipped: dedupe.skipped, failed, mapChars: JSON.stringify(map).length },
    };
  } finally {
    signal?.removeEventListener('abort', close);
    await browser.close().catch(() => {});
  }
}

/** 중복 이름 제거 → 공통 요소 분리 → 예산(문자 수) 안으로 축소. */
export function compressMap(
  site: string,
  base: string,
  raw: { pattern: string; data: RawPage }[],
  apis: string[],
  allowedHosts: readonly string[],
  maxChars = 16_000,
): InteractionMap {
  const pages = raw.map(({ pattern, data }) => {
    const links: string[] = [];
    for (const { text, href } of data.links) {
      if (!text || !/^https?:/.test(href)) continue;
      links.push(`${text}→${isAllowedUrl(href, allowedHosts) ? toUrlPattern(href) : new URL(href).host}`);
    }
    return { p: pattern, t: data.title, b: uniq(data.buttons, 40), i: uniq(data.inputs, 40), l: uniq(collapseLinks(links), 30) };
  });
  const inAll = (key: 'b' | 'l') =>
    pages.length < 2 ? [] : pages[0]![key].filter((x) => pages.every((pg) => pg[key].includes(x)));
  const commonB = inAll('b');
  const commonL = inAll('l');
  const strip = (pg: (typeof pages)[number], cap: number): PageMap => {
    const b = pg.b.filter((x) => !commonB.includes(x)).slice(0, cap);
    const l = pg.l.filter((x) => !commonL.includes(x)).slice(0, cap);
    const i = pg.i.slice(0, cap);
    return { p: pg.p, t: pg.t, ...(b.length ? { b } : {}), ...(i.length ? { i } : {}), ...(l.length ? { l } : {}) };
  };
  const build = (cap: number, count: number): InteractionMap => ({
    site,
    base,
    ...(commonB.length || commonL.length
      ? { common: { ...(commonB.length ? { b: commonB } : {}), ...(commonL.length ? { l: commonL } : {}) } }
      : {}),
    pages: pages.slice(0, count).map((pg) => strip(pg, cap)),
    api: apis.slice(0, 60),
  });
  let cap = 40;
  let count = pages.length;
  let map = build(cap, count);
  while (JSON.stringify(map).length > maxChars && (cap > 5 || count > 1)) {
    if (cap > 5) cap = Math.max(5, Math.floor(cap / 2));
    else count = Math.max(1, Math.floor(count * 0.7));
    map = build(cap, count);
  }
  return map;
}

/** 상품 카드처럼 같은 패턴을 가리키는 링크는 두 개까지만 남긴다. */
function collapseLinks(links: string[]): string[] {
  const counts = new Map<string, number>();
  return links.filter((l) => {
    const target = l.slice(l.lastIndexOf('→'));
    if (!target.includes(':')) return true;
    const n = (counts.get(target) ?? 0) + 1;
    counts.set(target, n);
    return n <= 2;
  });
}
