import { hasSecretQuery, MASK, maskSecrets, redactText } from './redact.js';
import type { Diagnostic, ExpectedErrorRule } from './types.js';

/** 케이스별 예상 오류 규칙. 화면, DB, qa-spec.md가 모두 여기의 검사를 거친다. */

export const MAX_EXPECTED_ERRORS = 20;
export const MAX_ERROR_PATTERN = 200;

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const FIELDS = ['kind', 'status', 'pattern', 'required'];

// ── 검사 ──
function checkRule(input: unknown): ExpectedErrorRule {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('규칙의 형식이 올바르지 않습니다.');
  const r = input as Record<string, unknown>;
  if (Object.keys(r).some((k) => !FIELDS.includes(k))) throw new Error('규칙에 알 수 없는 항목이 있습니다.');
  const { kind, status, pattern, required } = r;
  if (kind !== 'http' && kind !== 'console' && kind !== 'pageerror') throw new Error('종류는 HTTP, Console, 미처리 예외 중 하나여야 합니다.');
  if (status !== undefined) {
    if (kind !== 'http') throw new Error('상태 코드는 HTTP 규칙에만 쓸 수 있습니다.');
    if (status !== '4xx' && status !== '5xx' && !(Number.isInteger(status) && (status as number) >= 400 && (status as number) <= 599)) throw new Error('상태 코드는 400~599 사이의 정수나 4xx, 5xx여야 합니다.');
  }
  if (required !== undefined && typeof required !== 'boolean') throw new Error('필수 여부의 형식이 올바르지 않습니다.');
  if (pattern !== undefined && typeof pattern !== 'string') throw new Error('경로나 문구의 형식이 올바르지 않습니다.');
  const text = oneLine(pattern ?? '');
  if (text.length > MAX_ERROR_PATTERN) throw new Error(`경로나 문구는 ${MAX_ERROR_PATTERN}자까지 쓸 수 있습니다.`);
  if (/\p{Cc}/u.test(text)) throw new Error('경로나 문구에 쓸 수 없는 문자가 있습니다.');
  if (text) {
    const literal = text.split(MASK).join('');
    if (!literal.trim()) throw new Error('가려진 부분 말고 비교할 경로나 문구가 있어야 합니다.');
    if (hasSecretQuery(literal) || redactText(literal) !== literal) throw new Error('경로나 문구에 토큰이나 비밀번호로 보이는 값이 있습니다. 그 부분을 빼 주세요.');
  }
  return { kind, ...(status !== undefined ? { status: status as NonNullable<ExpectedErrorRule['status']> } : {}), ...(text ? { pattern: text } : {}), ...(required ? { required: true } : {}) };
}

/** 필수 여부만 다른 규칙은 같은 규칙으로 본다. */
const ruleKey = (r: ExpectedErrorRule) => [r.kind, r.status ?? '', (r.pattern ?? '').toLowerCase()].join('|');

/** 믿을 수 없는 값에서 규칙 목록을 읽는다. 하나라도 틀리면 이유를 담아 던진다. 돌려주는 값은 항목의 순서까지 일정하다. */
export function parseExpectedErrors(input: unknown): ExpectedErrorRule[] {
  if (!Array.isArray(input)) throw new Error('예상 오류 목록의 형식이 올바르지 않습니다.');
  if (input.length > MAX_EXPECTED_ERRORS) throw new Error(`예상 오류는 케이스마다 ${MAX_EXPECTED_ERRORS}개까지 등록할 수 있습니다.`);
  const seen = new Set<string>();
  return input.map((v, i) => {
    try {
      const rule = checkRule(v);
      if (seen.has(ruleKey(rule))) throw new Error('같은 규칙이 이미 있습니다.');
      seen.add(ruleKey(rule));
      return rule;
    } catch (e) {
      throw new Error(`예상 오류 ${i + 1}번: ${(e as Error).message}`);
    }
  });
}

// ── 대조 ──
const decode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

/** 대소문자를 무시한 부분 일치. 가린 자리(MASK)에는 아무 글자나 올 수 있다. 가리기 전과 후의 문구에 모두 맞아야 하기 때문이다. */
function contains(text: string, pattern: string): boolean {
  const haystack = oneLine(text).toLowerCase();
  let at = 0;
  for (const part of pattern.toLowerCase().split(MASK)) {
    const found = haystack.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return true;
}

/** `/`로 시작하는 패턴은 경로에서만 찾고, 쿼리는 패턴에 ?가 있을 때만 본다. `/login?next=/admin`이 `/admin` 규칙에 맞으면 안 된다. */
function urlContains(url: string, pattern: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return contains(url, pattern); }
  // `/`는 어느 주소에나 들어 있으므로 첫 화면의 주소만 뜻한다.
  if (pattern === '/') return u.pathname === '/';
  const text = `${pattern.startsWith('/') ? '' : u.origin}${u.pathname}${pattern.includes('?') ? u.search : ''}`;
  return contains(text, pattern) || contains(decode(text), pattern);
}

/** 등록 사이트에서 난 오류만 맞는다. 외부 오류는 실패로 치지 않으므로 허용할 것이 없고, 필수 오류를 대신해서도 안 된다. */
export function matchesRule(rule: ExpectedErrorRule, d: Diagnostic): boolean {
  if (rule.kind !== d.kind || !d.firstParty || d.exempt) return false;
  if (rule.kind !== 'http') return !rule.pattern || contains(d.message, rule.pattern);
  const status = d.status ?? 0;
  if (rule.status !== undefined && (typeof rule.status === 'number' ? rule.status !== status : `${Math.floor(status / 100)}xx` !== rule.status)) return false;
  return !rule.pattern || urlContains(d.url ?? '', rule.pattern);
}

// ── 리포트의 오류로 규칙 만들기 ──
/** 이 오류를 규칙으로 등록할 수 있는지. */
export const canExpect = (d: Diagnostic): boolean => d.firstParty && !d.exempt && !d.expected && (d.kind === 'http' || d.kind === 'console' || d.kind === 'pageerror');

/** 길이를 넘은 부분과 도중에 잘린 가림 표시를 뺀다. */
const clip = (s: string) => oneLine(s.replace(/… \(\d+자 생략\).*$/s, '')).slice(0, MAX_ERROR_PATTERN).replace(/•+$/, '').trim();

/** 이 오류만 가리키는 좁은 규칙. HTTP는 정확한 상태 코드와 경로, 나머지는 문구다. 쿼리와 비밀로 보이는 값은 넣지 않는다. */
export function ruleFromDiagnostic(d: Diagnostic): ExpectedErrorRule {
  if (!canExpect(d)) throw new Error('예상 오류로 등록할 수 없는 기록입니다.');
  let pattern: string;
  if (d.kind === 'http') {
    let pathname: string;
    try { ({ pathname } = new URL(d.url ?? '')); } catch { throw new Error('기록된 주소가 없거나 손상되어 규칙을 만들 수 없습니다. 케이스 편집에서 직접 등록해 주세요.'); }
    const readable = decode(pathname);
    pattern = clip(maskSecrets(/[\s?#"\p{Cc}]/u.test(readable) ? pathname : readable));
  } else {
    pattern = clip(maskSecrets(d.message));
    // 거의 다 가려진 문구는 다른 오류까지 허용하게 된다.
    if ((pattern.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 3) throw new Error('문구가 대부분 가려져 있어 규칙을 만들 수 없습니다. 케이스 편집에서 직접 등록해 주세요.');
  }
  const [rule] = parseExpectedErrors([{ kind: d.kind, ...(d.status !== undefined ? { status: d.status } : {}), pattern }]);
  if (!matchesRule(rule!, d)) throw new Error('이 오류에 맞는 규칙을 만들지 못했습니다. 케이스 편집에서 직접 등록해 주세요.');
  return rule!;
}

// ── 글로 쓰기: 리포트, 실패 사유, qa-spec.md ──
const LABEL: Record<ExpectedErrorRule['kind'], string> = { http: 'HTTP', console: 'Console', pageerror: '미처리 예외' };
/** 예: `HTTP 403 /api/admin`, `Console "저장 실패"`. 따옴표 없이 적으면 뜻이 달라질 수 있는 패턴은 JSON 문자열로 적는다. */
export function describeRule(r: ExpectedErrorRule): string {
  const pattern = r.pattern && (r.kind === 'http' && /^\/[^\s"()\\]*$/.test(r.pattern) ? r.pattern : JSON.stringify(r.pattern));
  return [LABEL[r.kind], r.status, pattern].filter((x) => x !== undefined && x !== '').join(' ');
}
export const formatRule = (r: ExpectedErrorRule): string => `${describeRule(r)}${r.required ? ' (필수)' : ''}`;

const HOW = '"HTTP 403 /api/admin (필수)", "Console \\"문구\\"", "미처리 예외 \\"문구\\"", "없음" 가운데 한 형식으로 적어 주세요.';
/** formatRule의 반대. 값이 맞는지는 parseExpectedErrors가 확인한다. */
export function readRule(text: string): Record<string, unknown> {
  const head = /^(HTTP|Console|콘솔|미처리\s*예외|pageerror)(?=[\s"(]|$)\s*(.*)$/i.exec(text.trim());
  if (!head) throw new Error(HOW);
  const name = head[1]!.toLowerCase();
  const kind = name === 'http' ? 'http' : name === 'console' || name === '콘솔' ? 'console' : 'pageerror';
  let rest = head[2]!;
  let status: number | string | undefined;
  const code = kind === 'http' ? /^(\d+|[45]xx)(?=[\s"(]|$)\s*(.*)$/i.exec(rest) : null;
  if (code) {
    status = /^\d+$/.test(code[1]!) ? Number(code[1]) : code[1]!.toLowerCase();
    rest = code[2]!;
  }
  const quoted = /^("(?:[^"\\]|\\.)*")\s*(?:\((필수|허용|required|allowed)\))?$/i.exec(rest);
  if (!quoted && rest.startsWith('"')) throw new Error(HOW);
  const bare = /^(.*?)\s*(?:\((필수|허용|required|allowed)\))?$/i.exec(rest)!;
  const [, value, mode] = quoted ?? bare;
  let pattern = value!;
  if (quoted) { try { pattern = JSON.parse(value!) as string; } catch { throw new Error(HOW); } }
  return { kind, ...(status !== undefined ? { status } : {}), ...(pattern ? { pattern } : {}), ...(/^(필수|required)$/i.test(mode ?? '') ? { required: true } : {}) };
}
