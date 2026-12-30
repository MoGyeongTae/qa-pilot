import type { BrowserContext } from 'playwright';

/** 로그인 상태(쿠키, localStorage, IndexedDB). 값은 모두 비밀이므로 기록이나 오류 문구에 넣지 않는다. */
export type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (o: Record<string, unknown>, ...keys: string[]) => keys.every((k) => typeof o[k] === 'string');

/**
 * 읽어 온 값이 StorageState인지 확인한다. 아니면 null.
 * Playwright는 `{}`도 받아 비로그인으로 실행하므로, 읽어 온 상태는 브라우저에 넘기기 전에 반드시 확인해야 한다.
 * 쿠키와 origins가 모두 빈 것은 정상이다. 모르는 항목은 그대로 둔다.
 */
export function parseStorageState(value: unknown): StorageState | null {
  if (!isObject(value) || !Array.isArray(value.cookies) || !Array.isArray(value.origins)) return null;
  const cookies = value.cookies.every((c) => isObject(c) && strings(c, 'name', 'value', 'domain', 'path') && c.domain !== '' && c.path !== ''
    && typeof c.expires === 'number' && typeof c.httpOnly === 'boolean' && typeof c.secure === 'boolean' && ['Strict', 'Lax', 'None'].includes(c.sameSite as string));
  const origins = value.origins.every((o) => isObject(o) && typeof o.origin === 'string' && URL.canParse(o.origin)
    && Array.isArray(o.localStorage) && o.localStorage.every((i) => isObject(i) && strings(i, 'name', 'value')) && (o.indexedDB === undefined || Array.isArray(o.indexedDB)));
  return cookies && origins ? (value as unknown as StorageState) : null;
}
