import type { CachedLocator } from './types.js';

/** 로케이터와 스냅샷의 글자만 다룬다. 브라우저가 필요 없다. */

export function describeLocator(l: CachedLocator): string {
  const own = l.by === 'role' ? `${l.value}${l.name === undefined ? '' : ` "${l.name}"`}` : `${l.by}="${l.value}"`;
  return [
    ...(l.frame ?? []).map((f) => `iframe(${f})`),
    ...(l.within ? [`${l.within.selector}${l.within.hasText ? `("${l.within.hasText}")` : ''}`] : []),
    own + (l.nth === undefined ? '' : ` (${l.count}개 중 ${l.nth + 1}번째)`),
  ].join(' > ');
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
