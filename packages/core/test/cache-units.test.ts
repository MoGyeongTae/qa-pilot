import { describe, expect, it } from 'vitest';
import { fromRelativePath, matchesUrl, parseCaseCache, specHash, toRelativePath } from '../src/index.js';
import { parseAria } from '../src/locator.js';

const move = (url: string, from: string, to: string) => fromRelativePath(toRelativePath(url, from)!, to);

describe('상대 경로', () => {
  it('Base URL의 하위 경로를 떼고 붙인다', () => {
    expect(toRelativePath('http://localhost:3000/a?q=1#h', 'http://localhost:3000/')).toEqual({ relativePath: '/a?q=1#h' });
    expect(move('http://localhost:3000/a?q=1#h', 'http://localhost:3000', 'https://x.com/app/')).toBe('https://x.com/app/a?q=1#h');
    expect(move('https://x.com/app/a', 'https://x.com/app', 'http://localhost:3000/')).toBe('http://localhost:3000/a');
    expect(move('https://x.com/app/', 'https://x.com/app/', 'http://localhost:3000/v2/')).toBe('http://localhost:3000/v2/');
    expect(move('https://x.com/app/index.html?a=1', 'https://x.com/app/index.html', 'http://localhost/')).toBe('http://localhost/?a=1');
    expect(move('https://x.com/app/b', 'https://x.com/app/index.html', 'http://localhost/')).toBe('http://localhost/b');
  });
  it('하위 경로 밖은 호스트 기준, 다른 도메인은 저장하지 않는다', () => {
    expect(toRelativePath('https://x.com/login', 'https://x.com/app/')).toEqual({ relativePath: '/login', relativeTo: 'host' });
    expect(move('https://x.com/login', 'https://x.com/app/', 'http://localhost/v2/')).toBe('http://localhost/login');
    expect(toRelativePath('https://x.com/apple', 'https://x.com/app/')).toMatchObject({ relativeTo: 'host' });
    expect(toRelativePath('https://y.com/a', 'https://x.com/')).toBeNull();
    expect(toRelativePath('https://www.x.com/a', 'https://x.com/')).toEqual({ relativePath: '/a' });
    expect(toRelativePath('https://x.com//evil.com/a', 'https://x.com/')).toBeNull();
    expect(new URL(fromRelativePath({ relativePath: '//evil.com' }, 'https://x.com/')).host).not.toBe('x.com');
  });
  it('주소 비교는 적은 만큼만 엄격하다', () => {
    expect(matchesUrl('http://a.com/x/?q=1#h', 'http://a.com/x')).toBe(true);
    expect(matchesUrl('http://a.com/x?q=2', 'http://a.com/x?q=1')).toBe(false);
    expect(matchesUrl('http://a.com/x/y', 'http://a.com/x')).toBe(false);
  });
});

describe('형식 검증', () => {
  const c = { title: 'a', steps: '', expected: '', path: '' };
  const good = { version: 1, specHash: specHash(c), steps: [{ action: 'goto', intent: 'i', relativePath: '/' }, { action: 'assert_text_visible', intent: 'i', value: '글' }] };
  it('해시는 의미 있는 항목에만 반응한다', () => {
    expect(specHash({ ...c, enabled: false, code: 'TC-09' } as never)).toBe(specHash(c));
    expect(specHash({ ...c, title: ' a\r\n' })).toBe(specHash(c));
    for (const k of ['title', 'steps', 'expected', 'path']) expect(specHash({ ...c, [k]: 'b' })).not.toBe(specHash(c));
    expect(specHash({ ...c, title: 'ab' })).not.toBe(specHash({ ...c, title: 'a', steps: 'b' }));
  });
  it('손상된 값과 모르는 버전은 null', () => {
    expect(parseCaseCache(JSON.stringify(good))).toEqual(good);
    const [first, last] = good.steps;
    for (const bad of ['', '{', 'null', [], { ...good, version: 2 }, { ...good, steps: [] }, { ...good, steps: [first] }, { ...good, steps: [last, first] },
      { ...good, steps: [{ ...first, relativePath: '//evil.com' }, last] }, { ...good, steps: [{ ...first, relativePath: '/\\evil.com' }, last] }, { ...good, steps: [first, { action: 'click', intent: 'i' }, last] },
      { ...good, steps: [first, { action: 'click', intent: 'i', locator: { by: 'role', value: 'button', nth: 3, count: 2 } }, last] }, { ...good, steps: [first, { action: 'constructor', intent: 'i' }, last] }]) {
      expect(parseCaseCache(bad)).toBeNull();
    }
  });
  it('접근성 스냅샷 첫 줄을 읽는다', () => {
    expect(parseAria('- button "저장 \\"A\\"" [disabled]')).toEqual({ role: 'button', name: '저장 "A"' });
    expect(parseAria("- 'link \"a: it''s\"':\n  - text: x")).toEqual({ role: 'link', name: "a: it's" });
    expect(parseAria('- text: x')).toBeNull();
  });
});
