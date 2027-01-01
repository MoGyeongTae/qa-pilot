/**
 * 브라우저와 Node fetch가 연결을 거부하는 1024번 이상의 포트(https://fetch.spec.whatwg.org/#port-blocking).
 * OS가 임시 포트로 나눠 줄 수 있고, 그러면 페이지가 ERR_UNSAFE_PORT로 열리지 않는다.
 */
const BLOCKED = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);

/** 테스트 서버를 브라우저로 열 수 있는 임시 포트에 띄우고 포트 번호를 돌려준다. host가 null이면 모든 주소에서 받는다. */
export async function listen(server, host = '127.0.0.1') {
  for (;;) {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, host ?? undefined, () => { server.off('error', reject); resolve(); }); });
    const { port } = server.address();
    if (!BLOCKED.has(port)) return port;
    await new Promise((resolve) => server.close(resolve));
  }
}
