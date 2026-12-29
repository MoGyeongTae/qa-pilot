import { createHash } from 'node:crypto';
import type { CachedAction, CachedLocator, CachedStep, CaseCache, QaCase } from './types.js';
import { hostKey } from './url.js';

/** 저장 형식이 바뀌면 올린다. 다른 버전의 캐시는 없는 것으로 다룬다. */
export const CACHE_VERSION = 1;

const norm = (s: string) => s.replace(/\r\n?/g, '\n').trim();

/** 실행 의미를 바꾸는 항목만 넣는다. 순서, 선택 상태, 코드, 그룹은 넣지 않는다. */
export function specHash(c: Pick<QaCase, 'title' | 'steps' | 'expected' | 'path'>): string {
  return createHash('sha256').update(JSON.stringify([c.title, c.steps, c.expected, c.path].map(norm))).digest('hex');
}

// ── 환경에 묶이지 않는 경로 ──
/** Base URL의 하위 경로. `/app/`과 `/app`은 `/app`, `/app/index.html`은 `/app`, 루트는 빈 문자열. */
function mountOf(base: URL): string {
  return base.pathname.replace(/\/[^/]*\.[^/]*$/, '').replace(/\/+$/, '');
}

/**
 * 절대 URL을 Base URL 아래의 경로로 바꾼다. 같은 호스트지만 Base URL의 하위 경로 밖이면 host 기준으로 남긴다.
 * 다른 도메인이면 null이다.
 */
export function toRelativePath(url: string, baseUrl: string): Pick<CachedStep, 'relativePath' | 'relativeTo'> | null {
  const u = new URL(url);
  const base = new URL(baseUrl);
  if (hostKey(u) !== hostKey(base)) return null;
  const mount = mountOf(base);
  const tail = u.search + u.hash;
  if (u.pathname === base.pathname) return { relativePath: `/${tail}` };
  if (u.pathname === mount || u.pathname.startsWith(`${mount}/`)) {
    const path = u.pathname.slice(mount.length) || '/';
    // `//x`는 다른 호스트로 읽히므로 하위 경로 기준으로 쓸 수 없다.
    if (!path.startsWith('//')) return { relativePath: path + tail };
  }
  return u.pathname.startsWith('//') ? null : { relativePath: u.pathname + tail, relativeTo: 'host' };
}

export function fromRelativePath(step: Pick<CachedStep, 'relativePath' | 'relativeTo'>, baseUrl: string): string {
  const base = new URL(baseUrl);
  const [, path, tail] = /^([^?#]*)(.*)$/s.exec(step.relativePath ?? '/')!;
  const full = step.relativeTo === 'host' ? path! : path === '/' ? base.pathname : mountOf(base) + path!;
  return new URL(full + tail!, base.origin).toString();
}

/** 기대 주소에 쿼리나 해시가 없으면 그 부분은 비교하지 않는다. 경로 끝의 /는 무시한다. */
export function matchesUrl(current: string, expected: string): boolean {
  const [c, e] = [new URL(current), new URL(expected)];
  const path = (u: URL) => u.pathname.replace(/\/+$/, '');
  return hostKey(c) === hostKey(e) && path(c) === path(e) && (!e.search || c.search === e.search) && (!e.hash || c.hash === e.hash);
}

// ── 저장된 JSON 검증 ──
const NEEDS: Record<CachedAction, ('locator' | 'value' | 'relativePath')[]> = {
  goto: ['relativePath'], click: ['locator'], fill: ['locator', 'value'], select: ['locator', 'value'], press: ['value'], reload: [], go_back: [],
  scroll: ['value'], wait: ['value'], set_dialog: ['value'],
  assert_text_visible: ['value'], assert_text_hidden: ['value'], assert_visible: ['locator'], assert_url: ['relativePath'],
};
/** 화면 상태를 바꾸지 않는 동작. 이것만 했다면 아직 첫 화면이다. */
const PASSIVE_ACTIONS: ReadonlySet<CachedAction> = new Set<CachedAction>(['wait', 'scroll', 'set_dialog']);
export const isAssertion = (action: string): boolean => action.startsWith('assert_');
/** 화면 상태를 바꾸는 동작인지. */
export const isMutation = (action: CachedAction): boolean => !PASSIVE_ACTIONS.has(action) && !isAssertion(action);
/** 시작 페이지를 연 뒤 화면을 바꾸는 조작이 없는 캐시. */
export const isFirstScreenOnly = (steps: readonly Pick<CachedStep, 'action'>[]): boolean => !steps.slice(1).some((s) => isMutation(s.action));

const str = (v: unknown): v is string => typeof v === 'string';
const optStr = (v: unknown) => v === undefined || str(v);
const index = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;

function validLocator(v: unknown): v is CachedLocator {
  if (!v || typeof v !== 'object') return false;
  const l = v as Record<string, unknown>;
  const w = l.within as Record<string, unknown> | undefined;
  return ['role', 'label', 'placeholder', 'text', 'testId', 'css'].includes(l.by as string) && str(l.value) && !!l.value && optStr(l.name) && optStr(l.hasText)
    && (w === undefined || (!!w && typeof w === 'object' && str(w.selector) && optStr(w.hasText)))
    && (l.frame === undefined || (Array.isArray(l.frame) && l.frame.every(str)))
    && ((l.nth === undefined && l.count === undefined) || (index(l.nth) && index(l.count) && (l.nth as number) < (l.count as number)));
}

function validStep(v: unknown): v is CachedStep {
  if (!v || typeof v !== 'object') return false;
  const s = v as Record<string, unknown>;
  if (!str(s.action) || !Object.hasOwn(NEEDS, s.action) || !str(s.intent)) return false;
  if (s.locator !== undefined && !validLocator(s.locator)) return false;
  if (!optStr(s.value) || !optStr(s.promptText)) return false;
  if (s.relativePath !== undefined && !(str(s.relativePath) && /^\/(?![/\\])/.test(s.relativePath))) return false;
  if (s.relativeTo !== undefined && s.relativeTo !== 'host') return false;
  return NEEDS[s.action as CachedAction].every((k) => s[k] !== undefined);
}

/** 손상되었거나 모르는 버전이면 null. 호출자는 캐시가 없는 것으로 다룬다. */
export function parseCaseCache(input: unknown): CaseCache | null {
  let v = input;
  if (str(v)) {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== 'object') return null;
  const c = v as Record<string, unknown>;
  if (c.version !== CACHE_VERSION || !str(c.specHash) || !Array.isArray(c.steps) || !c.steps.every(validStep)) return null;
  // 검증이 없는 캐시는 실행해도 아무것도 확인하지 못한다.
  if (c.steps[0]?.action !== 'goto' || !c.steps.some((s) => isAssertion(s.action))) return null;
  return { version: CACHE_VERSION, specHash: c.specHash, steps: c.steps };
}

/** 지금 케이스 내용에 그대로 쓸 수 있는 캐시만 돌려준다. */
export function usableCache(cache: unknown, testCase: Pick<QaCase, 'title' | 'steps' | 'expected' | 'path'>): CaseCache | null {
  const parsed = parseCaseCache(cache);
  return parsed && parsed.specHash === specHash(testCase) ? parsed : null;
}
