import ts from 'node:module';
import { describe, expect, it } from 'vitest';
import { exportPlaywright, playwrightFileName, type CachedStep, type PlaywrightCase, type PlaywrightExport } from '../src/index.js';

const TOKEN = 'tok-3f9a7c51e2d84b06';
const steps: CachedStep[] = [
  { action: 'goto', intent: '열기', relativePath: '/' },
  { action: 'click', intent: '저장', locator: { by: 'role', value: 'button', name: '저장' } },
  { action: 'assert_text_visible', intent: '확인', value: '저장 완료' },
];
const item = (x: Partial<PlaywrightCase> = {}): PlaywrightCase => ({ suite: '기본', code: 'TC-01', title: '저장', viewport: 'pc', steps, expectedErrors: [], session: null, ...x });
const admin = { id: 'p1', name: '관리자', login: true, headerNames: ['Authorization'] };
const make = (cases: PlaywrightCase[], x: Partial<PlaywrightExport> = {}, headerValues: string[] = [], apiKeys: string[] = []) =>
  exportPlaywright({ siteName: '사이트', envName: 'Local', baseUrl: 'http://127.0.0.1:1/', at: 0, fileName: 'qa.spec.ts', timeoutMs: 60_000, cases, ...x }, { headerValues, apiKeys });
/** 타입을 지운 코드를 실제로 실행해, 문자열이 원래 값으로 돌아오고 다른 코드가 실행되지 않는지 본다. */
function load(code: string) {
  const js = ts.stripTypeScriptTypes(code).replace(/^import .*$/m, '');
  const calls: { titles: string[]; bodies: ((x: { app: unknown }) => Promise<void>)[] } = { titles: [], bodies: [] };
  const test = Object.assign((title: string, body: (x: { app: unknown }) => Promise<void>) => { calls.titles.push(title); calls.bodies.push(body); }, {
    use: () => {}, describe: Object.assign((title: string, f: () => void) => { calls.titles.push(title); f(); }, { configure: () => {} }), extend: () => test,
  });
  new Function('expect', 'base', 'process', js)(null, test, { env: {} });
  return calls;
}

describe('코드로 옮기는 글자', () => {
  const NASTY = ['*/ throw new Error("x") /*', '`${process.exit(1)}`', "'); throw 1; ('", '"); throw 1; ("', '\\', 'a\\', '\\u0041', 'a\nthrow 1', 'a\r\nthrow 1', 'a\u2028throw 1', 'a\u2029throw 1', 'a\u0085throw 1', 'a\vthrow 1\f', '\ud800', '끝\udc00', '\u202e뒤집힘\u2066', '\0\u007f', '</script>', '👩‍💻', '//# sourceMappingURL=data:x', '\u{e0001}태그'];
  it.each(NASTY)('%j', async (text) => {
    const nasty = item({
      suite: text, code: text, title: text, session: { ...admin, name: text },
      steps: [steps[0]!, { ...steps[1]!, intent: text, locator: { by: 'css', value: text, hasText: text, within: { selector: text, hasText: text }, frame: [text] } }, { ...steps[2]!, intent: text, value: text }],
      expectedErrors: [{ kind: 'console', pattern: text }],
    });
    const { code } = make([nasty], { siteName: text, envName: text, fileName: text });
    // 코드에는 줄바꿈으로 읽히거나 보이지 않는 문자가 그대로 남지 않는다.
    expect(code!.replaceAll('\n', '')).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u);
    const { bodies } = load(code!);
    const seen: unknown[] = [];
    const locator: unknown = new Proxy({}, { get: (_t, name) => (...args: unknown[]) => { seen.push([name, ...args]); return locator; } });
    const app = { page: locator, errors: { expect: (...a: unknown[]) => seen.push(a) }, goto: () => {}, click: () => {}, check: (c: { what: string }) => seen.push(c.what), expectChange: () => {} };
    await bodies[0]!({ app });
    expect(seen).toEqual([[{ kind: 'console', pattern: text }], ['frameLocator', text], ['locator', text, { hasText: text }], ['locator', text, { hasText: text }], `보여야 할 문구: ${text}`]);
  });
  it('같은 입력이면 같은 코드가 나오고, 시각은 인자로만 정해진다', () => {
    expect(make([item()]).code).toBe(make([item()]).code);
    expect(make([item()], { at: 86_400_000 }).code).toBe(make([item()]).code!.replace('1970-01-01T', '1970-01-02T'));
  });
});

describe('테스트 이름', () => {
  it('코드, 제목, 화면 크기가 모두 같아도 파일 안에서 겹치지 않는다', () => {
    const { code } = make([item(), item(), item({ suite: ' ' }), item({ suite: '' }), item({ viewport: 'mobile' }), item({ title: '저장 (2)' }), item({ title: ' 저장\n' })]);
    const names = load(code!).titles.filter((t) => t.startsWith('['));
    expect(names).toHaveLength(7);
    expect(new Set(names).size).toBe(7);
    expect(load(code!).titles).toContain('이름 없는 그룹');
  });
  it('화면 크기와 세션이 하나뿐이면 그룹을 겹쳐 만들지 않는다', () => {
    expect(load(make([item(), item({ code: 'TC-02' })]).code!).titles).toEqual(['기본', '[TC-01 · PC] 저장', '[TC-02 · PC] 저장']);
    expect(load(make([item(), item({ viewport: 'mobile', session: admin })]).code!).titles).toEqual(['기본', 'PC', '[TC-01 · PC] 저장', '모바일 · 관리자', '[TC-01 · 모바일] 저장']);
  });
});

describe('환경 변수 이름', () => {
  const names = (...cases: PlaywrightCase[]) => [...new Set(make(cases).code!.match(/QA_[A-Z0-9_]+/g))];
  it('한글 이름, 기호만 다른 헤더, 이름이 같은 다른 세션이 겹치지 않는다', () => {
    const headerNames = ['X-Api_Key', 'X-Api-Key', 'X.Api.Key', '!'];
    const vars = names(item({ session: { id: 'p1', name: '관리자', login: true, headerNames } }), item({ session: { id: 'p2', name: '운영자', login: true, headerNames } }), item({ session: { id: 'p3', name: '운영자!', login: true, headerNames } }));
    expect(vars).toHaveLength(15);
    for (const v of vars) expect(v).toMatch(/^QA_(STORAGE_STATE|HEADER)(_[A-Z0-9]+)*_[0-9A-F]{8}$/);
  });
  it('한 케이스만 내보내도 전부 내보내도 같고, 다른 사이트와는 다르다', () => {
    const one = item({ session: admin });
    expect(names(item({ session: { ...admin, id: 'p0', name: 'Guest A' } }), one)).toEqual(expect.arrayContaining(names(one)));
    const other = make([one], { baseUrl: 'http://127.0.0.1:2/' }).code!.match(/QA_[A-Z0-9_]+/g)!;
    expect(names(one).some((n) => other.includes(n))).toBe(false);
  });
  it('비로그인 케이스만 있으면 환경 변수를 요구하지 않는다', () => {
    expect(names(item())).toEqual([]);
    expect(make([item()]).code).not.toMatch(/interface Session|sendHeaders/);
  });
});

describe('비밀 값', () => {
  const bearer = [`Bearer ${TOKEN}`];
  const places: [string, Partial<PlaywrightCase>][] = [
    ['그룹 이름', { suite: `그룹 ${TOKEN}` }], ['케이스 코드', { code: TOKEN }], ['제목', { title: `${TOKEN} 저장` }], ['세션 이름', { session: { ...admin, name: TOKEN } }], ['헤더 이름', { session: { ...admin, headerNames: [TOKEN] } }],
    ['예상 오류', { expectedErrors: [{ kind: 'http', pattern: `/k/${TOKEN}` }] }],
    ['의도', { steps: [steps[0]!, { ...steps[1]!, intent: TOKEN }, steps[2]!] }], ['입력값', { steps: [steps[0]!, { action: 'press', intent: 'a', value: TOKEN }, steps[2]!] }],
    ['주소', { steps: [{ ...steps[0]!, relativePath: `/${encodeURIComponent(TOKEN)}` }, ...steps.slice(1)] }],
    ['영역', { steps: [steps[0]!, { ...steps[1]!, locator: { by: 'role', value: 'button', within: { selector: 'li', hasText: TOKEN } } }, steps[2]!] }],
    ['CSS로 바뀐 글자', { steps: [steps[0]!, { ...steps[1]!, locator: { by: 'css', value: `#${TOKEN.replace('tok', '\\74 ok')}` } }, steps[2]!] }],
    ['보이지 않는 문자로 나눈 주석', { steps: [steps[0]!, { ...steps[1]!, intent: TOKEN.replace('9a', '9\u200ba') }, steps[2]!] }],
  ];
  it.each(places)('%s에 있으면 그 케이스만 빼고 이유에 값을 넣지 않는다', (_name, part) => {
    const r = make([item(part), item({ code: 'TC-02' })], {}, bearer);
    expect(r.included.map((c) => c.code)).toEqual(['TC-02']);
    expect(r.excluded).toHaveLength(1);
    expect(r.excluded[0]!.reason + r.code).not.toContain(TOKEN.slice(0, 8));
  });
  it.each([['siteName', '사이트 이름'], ['envName', '환경 이름'], ['baseUrl', '환경 주소']] as const)('%s에 있으면 전부 내보내지 않는다', (key, where) => {
    const value = key === 'baseUrl' ? `http://127.0.0.1:1/${TOKEN}/` : `이름 ${TOKEN}`;
    const attempt = () => make([item()], { [key]: value }, bearer);
    expect(attempt).toThrow(where);
    expect(attempt).not.toThrow(TOKEN);
  });
  it('세션 이름에 있으면 이유에 세션 이름만 적는다', () => {
    const session = { ...admin, name: `관리자 ${TOKEN}` };
    const { excluded } = make([item({ session }), item({ session: { ...session, headerNames: [] } })], {}, [TOKEN]);
    expect(excluded.map((x) => x.reason.split('에 ')[0])).toEqual(['세션 이름', '세션 이름']);
  });
  it('API 키와, 등록하지 않았어도 토큰 모양인 값을 찾는다', () => {
    expect(make([item({ title: 'custom-key-000 확인' })], {}, [], ['custom-key-000']).code).toBeNull();
    expect(make([item({ title: 'sk-abcdefgh12345678' })]).excluded[0]!.reason).toContain('제목');
    expect(make([item({ steps: [{ ...steps[0]!, relativePath: '/?token=abc' }, ...steps.slice(1)] })]).excluded[0]!.reason).toContain('주소에 토큰');
  });
  it('여섯 자보다 짧은 값은 입력값 전체가 같을 때만 막는다', () => {
    const typed = (value: string) => item({ steps: [steps[0]!, { action: 'fill', intent: '입력', locator: { by: 'label', value: '키' }, value }, steps[2]!] });
    expect(make([typed(' dev1 ')], {}, ['dev1']).excluded[0]!.reason).toContain('6자보다 짧은');
    expect(make([typed('ab1')], {}, ['Bearer ab1']).code).toBeNull();
    // 흔한 글자까지 막으면 아무것도 내보낼 수 없다.
    expect(make([typed('dev1 서버'), item({ title: 'dev1 확인' })], { envName: 'dev1' }, ['dev1']).included).toHaveLength(2);
  });
  it('내보낼 케이스가 없으면 코드가 없다', () => expect(make([])).toEqual({ code: null, included: [], excluded: [] }));
  it('등록한 사이트 밖의 주소는 뺀다', () => expect(make([item({ steps: [{ ...steps[0]!, relativePath: '/\t/evil.example/x', relativeTo: 'host' }, ...steps.slice(1)] })]).excluded[0]!.reason).toContain('사이트 밖'));
});

it('파일 이름은 어느 OS에서나 쓸 수 있다', () => {
  expect(playwrightFileName('데모 상점', 'TC-01')).toBe('qa-데모-상점-TC-01.spec.ts');
  for (const bad of ['con', 'NUL', '../../etc', 'a:b*?"<>|', '...', '', ' ', '\u202e', '가'.repeat(300), 'C:\\x', 'a\0b']) expect(playwrightFileName(bad)).toMatch(/^qa(-[\p{L}\p{N}]+)*\.spec\.ts$/u);
  expect(playwrightFileName('가'.repeat(300)).length).toBeLessThan(60);
  expect(playwrightFileName('\u1100\u1161')).toBe('qa-가.spec.ts');
});
