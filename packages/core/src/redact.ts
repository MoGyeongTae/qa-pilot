const SENSITIVE = /pass(word|wd|code)?|pwd|secret|token|authorization|api[-_]?key|credential|session|cookie|card|cvc|cvv|ssn|otp|비밀번호/i;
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

export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    for (const key of [...u.searchParams.keys()]) if (SENSITIVE.test(key) || /^(code|sig|signature|state)$/i.test(key)) u.searchParams.set(key, '***');
    return truncate(u.toString(), 500);
  } catch {
    return truncate(url, 500);
  }
}
