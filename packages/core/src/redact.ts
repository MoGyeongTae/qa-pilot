/** 어디서든 비밀로 보는 이름 */
const SECRET = 'pwd|secret|token|authorization|api[-_]?key|credential|session|otp';
/** 로그인과 서명에 쓰는 쿼리 이름. 흔한 낱말이라 전체가 같을 때만 비밀로 본다. */
const SIGNED = 'code|sig|signature|state';
/** 기록에서 가리는 이름. 가려도 잃는 것이 적으므로 넓게 잡는다. */
const SENSITIVE = new RegExp(`pass(word|wd|code)?|${SECRET}|cookie|card|cvc|cvv|ssn|비밀번호`, 'i');
const SIGNED_KEY = new RegExp(`^(${SIGNED})$`, 'i');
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

export function redactText(text: string): string {
  return text
    .replace(/\bBearer\s+[\w.~+/=-]+/gi, `Bearer ${MASK}`)
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, MASK)
    .replace(/\b(sk|pk|rk)-[\w*-]{8,}/g, MASK)
    .replace(/\bAIza[\w-]{20,}/g, MASK)
    .replace(/\b(ya29\.|gh[pousr]_|1\/\/)[\w.-]{10,}/g, MASK);
}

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

export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    for (const key of [...u.searchParams.keys()]) if (SENSITIVE.test(key) || SIGNED_KEY.test(key)) u.searchParams.set(key, '***');
    return truncate(u.toString(), 500);
  } catch {
    return truncate(url, 500);
  }
}

/** 주소의 쿼리나 해시에 토큰처럼 보이는 값이 있는지. */
export function hasSecretQuery(path: string): boolean {
  return SECRET_QUERY.test(path);
}
