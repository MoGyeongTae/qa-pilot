/** 어디서든 비밀로 보는 이름 */
const SECRET = 'pwd|secret|token|authorization|api[-_]?key|credential|session|otp';
/** 로그인과 서명에 쓰는 쿼리 이름. 흔한 낱말이라 전체가 같을 때만 비밀로 본다. */
const SIGNED = 'code|sig|signature|state';
/** 기록에서 가리는 이름. 가려도 잃는 것이 적으므로 넓게 잡는다. */
export const SENSITIVE = new RegExp(`pass(word|wd|code)?|${SECRET}|cookie|card|cvc|cvv|ssn|비밀번호`, 'i');
export const SIGNED_KEY = new RegExp(`^(${SIGNED})$`, 'i');
/** 저장하면 안 되는 주소. SENSITIVE와 범위가 다르다(card, cookie, pass 등은 막지 않는다). 합치면 캐시하지 않는 조건이 바뀐다. */
const SECRET_QUERY = new RegExp(`[?#&]([^=&#]*(passw|${SECRET})[^=&#]*|${SIGNED})=[^&#]`, 'i');
export const MASK = '••••••';

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}… (${text.length - max}자 생략)` : text;
}

function walk(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(walk);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SENSITIVE.test(k) ? MASK : walk(v)]));
  }
  return value;
}

/** 요청/응답 본문에서 민감해 보이는 필드를 가리고 길이를 줄인다. */
export function redactBody(body: string, max = 600): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === 'object') return truncate(JSON.stringify(walk(parsed)), max);
  } catch {
    /* JSON이 아니면 아래에서 처리 */
  }
  const masked = redactText(body).replace(/([\w.-]+)=([^&\s]*)/g, (m, k: string) => (SENSITIVE.test(k) ? `${k}=${MASK}` : m));
  return truncate(masked, max);
}

/** 이름 없이도 알아볼 수 있는 토큰의 모양과, 그 자리에 넣을 글. 내보낸 Playwright 코드도 이 목록을 그대로 쓴다. */
export const TOKEN_SHAPES: readonly (readonly [RegExp, string])[] = [
  [/\bBearer\s+[\w.~+/=-]+/gi, `Bearer ${MASK}`],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, MASK],
  [/\b(sk|pk|rk)-[\w*-]{8,}/g, MASK],
  [/\bAIza[\w-]{20,}/g, MASK],
  [/\b(ya29\.|gh[pousr]_|1\/\/)[\w.-]{10,}/g, MASK],
];
export const redactText = (text: string): string => TOKEN_SHAPES.reduce((out, [shape, by]) => out.replace(shape, by), text);

/** 이름과 값이 함께 적힌 비밀. 예: `password: abc`, `"token":"abc"`, `Authorization: Basic abc` */
const NAMED_SECRET = new RegExp(`((?:[\\w.-]*(?:${SENSITIVE.source})[\\w.-]*|토큰|암호|인증번호)["']?\\s*[:=]\\s*["']?)(?:(?:Basic|Bearer|Digest)\\s+)?[^\\s"',;&)}]+`, 'gi');
/** 글자와 숫자가 섞인 긴 값. UUID는 비밀이 아닌 id로 본다. */
const OPAQUE = /(?<![\w-])(?![0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\w-]))(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{20,}(?![\w-])/gi;
/** 문구를 규칙이나 파일로 옮겨 저장하기 전에 가린다. 기록할 때보다 엄격해 주소의 쿼리와 해시는 통째로 가린다. */
export function maskSecrets(text: string): string {
  return redactText(text)
    .replace(/((?:https?:\/\/|\/)[^\s?#"'<>()]*)[?#][^\s"'<>)]*/g, `$1${MASK}`)
    .replace(NAMED_SECRET, `$1${MASK}`)
    .replace(OPAQUE, MASK);
}

const SECRET_WORD = '비밀 ?번호|비번|암호|패스 ?워드|토큰|인증 ?번호|시크릿|pass ?word|passwd|passcode|pwd|pw|secret|(?:access |refresh )?token|api[ _-]?key|otp|authorization';
/** 값까지 적은 표기만 본다. `비밀번호: abc`, `pw=abc`는 물론 `비밀번호 qwer1234`처럼 숫자가 섞인 값이 바로 이어진 것도 막는다. */
const SECRET_NOTE = new RegExp(`(?<![\\p{L}\\p{N}])(?:${SECRET_WORD})(?:\\s*[:=]\\s*\\S|(?:은|는|이|가)?\\s+(?=[\\x21-\\x7e]*\\d)[\\x21-\\x7e]{4,}(?![^\\s]))`, 'iu');
/**
 * 사람이 적은 이름이나 메모에 토큰이나 비밀번호로 보이는 값이 있는지. `비밀번호 변경 테스트` 같은 문장은 막지 않는다.
 * 명백한 표기만 찾는다. 다른 말 없이 적은 짧은 비밀번호까지 알아내지는 못한다.
 */
export function hasSecretNote(input: string): boolean {
  const text = input.normalize('NFKC');
  return SECRET_NOTE.test(text) || redactText(text) !== text || text.search(OPAQUE) >= 0 || hasSecretQuery(text) || /:\/\/[^\s/@]+:[^\s/@]+@/.test(text);
}

/** clean은 길이를 줄이기 전에 부른다. 먼저 자르면 비밀 값의 앞부분만 남아 찾을 수 없다. */
export function redactUrl(url: string, clean: (s: string) => string = (s) => s): string {
  try {
    const u = new URL(url);
    for (const key of [...u.searchParams.keys()]) if (SENSITIVE.test(key) || SIGNED_KEY.test(key)) u.searchParams.set(key, '***');
    return truncate(clean(u.toString()), 500);
  } catch {
    return truncate(clean(url), 500);
  }
}

/** 주소의 쿼리나 해시에 토큰처럼 보이는 값이 있는지. */
export function hasSecretQuery(path: string): boolean {
  return SECRET_QUERY.test(path);
}
