import { describe, expect, it } from 'vitest';
import { trustedUrlCheck } from '../src/main/trustedUrl';

const INDEX = 'file:///C:/app/renderer/index.html';

describe('화면 주소 확인', () => {
  const dev = trustedUrlCheck('http://localhost:5173', INDEX);
  it.each(['http://localhost:5173', 'http://localhost:5173/', 'http://localhost:5173/a?b#c', 'HTTP://LOCALHOST:5173/'])('개발 모드에서 %s는 믿는다', (url) => {
    expect(dev(url)).toBe(true);
    expect(trustedUrlCheck('http://localhost:5173/', INDEX)(url)).toBe(true);
  });
  it.each([
    'http://localhost:5173.evil.test/', 'http://localhost:51730/', 'http://localhost:5173@evil.test/', 'https://localhost:5173/', 'http://127.0.0.1:5173/', 'http://localhost/',
    'blob:http://localhost:5173/1', 'data:text/html,x', INDEX, 'about:blank', '', 'localhost:5173', 'http://', '글자',
  ])('개발 모드에서 %j는 거부한다', (url) => {
    expect(dev(url)).toBe(false);
  });
  it('개발 서버 주소가 잘못되었으면 아무것도 믿지 않는다', () => {
    for (const url of ['잘못된 주소', 'null', 'about:blank']) expect(trustedUrlCheck('잘못된 주소', INDEX)(url)).toBe(false);
  });
  it('배포 모드는 쿼리와 해시를 뺀 화면 파일 주소만 믿는다', () => {
    const packaged = trustedUrlCheck(undefined, INDEX);
    expect([INDEX, `${INDEX}?a`, `${INDEX}#b`].map(packaged)).toEqual([true, true, true]);
    expect(['file:///C:/app/renderer/other.html', `${INDEX}.evil`, 'http://localhost:5173/', ''].map(packaged)).toEqual([false, false, false, false]);
  });
});
