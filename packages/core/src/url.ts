const TRACKING = /^(utm_\w+|gclid|fbclid|msclkid|_ga|ref|referrer)$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 사용자가 입력한 주소를 검증·정규화한다. 스킴이 없으면 localhost는 http, 나머지는 https로 본다. */
export function parseSiteUrl(input: string): URL {
  let text = input.trim();
  if (!text) throw new Error('URL을 입력해 주세요.');
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(text)) {
    text = (isLocalHost(text.split(/[/:?#]/)[0] ?? '') ? 'http://' : 'https://') + text;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error('올바른 URL이 아닙니다.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('http 또는 https 주소만 사용할 수 있습니다.');
  if (url.username || url.password) throw new Error('URL에 아이디나 비밀번호를 넣을 수 없습니다.');
  return url;
}

export function isLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '0.0.0.0' ||
    /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  );
}

export function inferEnvKind(url: URL): 'local' | 'staging' | 'prod' {
  if (isLocalHost(url.hostname)) return 'local';
  if (/(^|[.-])(staging|stage|stg|dev|test|preview|qa|beta)([.-]|$)/i.test(url.hostname)) return 'staging';
  return 'prod';
}

/** www 유무만 다른 호스트는 같은 사이트로 본다. 포트는 구분한다. */
export function hostKey(url: URL | string): string {
  const u = typeof url === 'string' ? new URL(url) : url;
  return u.host.toLowerCase().replace(/^www\./, '');
}

/** 로그인 세션을 함께 쓸 수 있는 주소인지 비교하는 키. 스킴, 호스트, 포트를 구분하고, 기본 포트를 적거나 생략한 것과 www 유무는 같은 주소로 본다. */
export function originKey(url: URL | string): string {
  const u = typeof url === 'string' ? new URL(url) : url;
  return `${u.protocol}//${hostKey(u)}`;
}

/** 등록된 사이트 호스트 안의 http(s) 주소인지 확인한다. */
export function isAllowedUrl(url: string, allowedHosts: readonly string[]): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return allowedHosts.includes(hostKey(u));
  } catch {
    return false;
  }
}

/** 방문 중복 판단용 정규화: 해시·추적 파라미터 제거, 쿼리 정렬. 해시 라우터(#/path)는 유지한다. */
export function normalizeUrl(input: string, base?: string): string | null {
  let u: URL;
  try {
    u = new URL(input, base);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!/^#!?\//.test(u.hash)) u.hash = '';
  for (const key of [...u.searchParams.keys()]) if (TRACKING.test(key)) u.searchParams.delete(key);
  u.searchParams.sort();
  if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, '') || '/';
  return u.toString();
}

function segmentPattern(raw: string): string {
  let s = raw;
  try {
    s = decodeURIComponent(raw);
  } catch {
    /* 잘못된 인코딩은 원문 그대로 비교 */
  }
  if (/^\d+$/.test(s)) return ':id';
  if (UUID.test(s)) return ':id';
  if (/^\d{4}-\d{2}(-\d{2})?$/.test(s)) return ':date';
  if (/^[0-9a-f]{12,}$/i.test(s) && /\d/.test(s)) return ':id';
  if (/^(?=.*\d)(?=.*[a-z])[A-Za-z0-9_-]{16,}$/i.test(s) && !/^[a-z]+(-[a-z]+)+$/i.test(s)) return ':id';
  if (/^[\w가-힣]+(-[\w가-힣]+)*-\d+$/.test(s)) return ':slug';
  return s;
}

/** `/product/12?tab=info` → `/product/:id?tab` */
export function toUrlPattern(input: string): string {
  const u = new URL(input);
  const path = u.pathname.split('/').map((s) => (s ? segmentPattern(s) : s)).join('/').replace(/(.)\/+$/, '$1');
  const keys = [...new Set([...u.searchParams.keys()].filter((k) => !TRACKING.test(k)))].sort();
  const hash = /^#!?\//.test(u.hash)
    ? u.hash.split('?')[0]!.split('/').map((s) => (s && !s.startsWith('#') ? segmentPattern(s) : s)).join('/')
    : '';
  return path + (keys.length ? `?${keys.join('&')}` : '') + hash;
}

/**
 * 같은 패턴의 URL은 한 번만 통과시킨다. 숫자·UUID로 드러나지 않는 슬러그(`/blog/hello`, `/blog/world`…)는
 * 같은 부모 아래 형제가 siblingLimit을 넘으면 `:slug`로 묶어 더 방문하지 않는다.
 */
export class UrlDeduper {
  private seen = new Set<string>();
  private siblings = new Map<string, Set<string>>();
  skipped = 0;
  constructor(private siblingLimit = 8) {}

  accept(url: string): boolean {
    const pattern = toUrlPattern(url);
    if (this.seen.has(pattern)) {
      this.skipped++;
      return false;
    }
    const path = pattern.split(/[?#]/)[0]!;
    const cut = path.lastIndexOf('/');
    const parent = path.slice(0, cut);
    const leaf = path.slice(cut + 1);
    if (parent && !leaf.startsWith(':')) {
      const set = this.siblings.get(parent) ?? new Set<string>();
      this.siblings.set(parent, set);
      if (!set.has(leaf) && set.size >= this.siblingLimit) {
        this.skipped++;
        return false;
      }
      set.add(leaf);
    }
    this.seen.add(pattern);
    return true;
  }
}

/** `*`는 한 구간, `**`는 여러 구간. `/admin/**`은 `/admin`에도 맞는다. */
function matchPath(pathname: string, glob: string): boolean {
  let g = glob.trim();
  if (!g) return false;
  if (!g.startsWith('/')) g = '/' + g;
  const re = g
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\/\*\*/g, '\u0001')
    .replace(/\*\*/g, '\u0002')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0001/g, '(?:/.*)?')
    .replace(/\u0002/g, '.*');
  return new RegExp(`^${re}$`).test(pathname);
}

export function passesPathFilter(pathname: string, include: readonly string[] = [], exclude: readonly string[] = []): boolean {
  if (exclude.some((g) => matchPath(pathname, g))) return false;
  return include.length === 0 || include.some((g) => matchPath(pathname, g));
}
