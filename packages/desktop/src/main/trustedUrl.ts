/** http(s) 주소의 origin. 잘못된 주소이거나 blob:, data: 같은 주소면 null. */
function webOrigin(url: string): string | null {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.origin : null;
  } catch {
    return null;
  }
}

/** 우리 화면의 주소인지 확인하는 함수를 만든다. 개발 모드는 개발 서버와 같은 origin, 배포 모드는 화면 파일 하나만 믿는다. */
export function trustedUrlCheck(devUrl: string | undefined, indexHref: string): (url: string) => boolean {
  if (!devUrl) return (url) => url.split(/[?#]/)[0] === indexHref;
  const origin = webOrigin(devUrl);
  return (url) => origin !== null && webOrigin(url) === origin;
}
