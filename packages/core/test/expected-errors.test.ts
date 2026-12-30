import { describe, expect, it } from 'vitest';
import { diffErrors, evaluateDiagnostics, matchesRule, parseExpectedErrors, parseQaSpec, ruleFromDiagnostic, serializeQaSpec, specHash, type Diagnostic, type ErrorPolicy, type ExpectedErrorRule, type QaCase } from '../src/index.js';
import { MASK, redactText } from '../src/redact.js';

const http = (status: number, path = '/api/admin', extra: Partial<Diagnostic> = {}): Diagnostic => ({ kind: 'http', stepIndex: 1, message: `[${status}] GET ${path}`, url: `http://a.test${path}`, method: 'GET', status, firstParty: true, ...extra });
const log = (message: string, extra: Partial<Diagnostic> = {}): Diagnostic => ({ kind: 'console', stepIndex: 1, message, firstParty: true, ...extra });
const crash = (message: string, extra: Partial<Diagnostic> = {}): Diagnostic => ({ ...log(message, extra), kind: 'pageerror' });

describe('evaluateDiagnostics', () => {
  const all = [http(500), crash('Uncaught Error: x'), http(404), http(403, '/x', { firstParty: false }), log('실패'), log('외부', { firstParty: false }), http(503, '/y', { firstParty: false }),
    crash('외부', { firstParty: false }), log('CORS', { exempt: 'browser_message' }), http(404, '/favicon.ico', { exempt: 'auto_request' }), { ...log('느림'), kind: 'slow' as const }, { ...log('끊김'), kind: 'network' as const }];
  const off: ErrorPolicy = { failOnHardErrors: false, failOn4xx: false, failOnConsoleError: false };
  it.each<[string, Partial<ErrorPolicy> | undefined, number[]]>([
    ['기본값', undefined, [0, 1, 2]], ['모두 끔', off, []], ['5xx·예외만', { ...off, failOnHardErrors: true }, [0, 1]], ['4xx만', { ...off, failOn4xx: true }, [2]], ['console만', { ...off, failOnConsoleError: true }, [4]],
    ['모두 켬', { failOnConsoleError: true }, [0, 1, 2, 4]],
  ])('%s: 등록 사이트의 오류만 기준에 따라 실패로 본다', (_n, policy, want) => {
    expect(evaluateDiagnostics(all, policy).unexpectedFailures).toEqual(want.map((i) => all[i]));
  });
  it.each<[string, ExpectedErrorRule, Diagnostic[], number, number]>([
    ['허용 + 발생', { kind: 'http', status: 403 }, [http(403)], 0, 0],
    ['허용 + 미발생', { kind: 'http', status: 403 }, [], 0, 0],
    ['필수 + 발생', { kind: 'http', status: 403, required: true }, [http(403)], 0, 0],
    ['필수 + 미발생', { kind: 'http', status: 403, required: true }, [], 0, 1],
    ['필수 미발생과 예상 외 실패', { kind: 'http', status: 403, required: true }, [http(404)], 1, 1],
    ['외부 403은 필수를 채우지 못한다', { kind: 'http', status: 403, required: true }, [http(403, '/api/admin', { firstParty: false })], 0, 1],
    ['브라우저 문구는 필수를 채우지 못한다', { kind: 'console', required: true }, [log('blocked by CORS', { exempt: 'browser_message' })], 0, 1],
    ['자동 요청은 필수를 채우지 못한다', { kind: 'http', status: 404, required: true }, [http(404, '/favicon.ico', { exempt: 'auto_request' })], 0, 1],
  ])('%s', (_n, rule, list, unexpected, missing) => {
    const r = evaluateDiagnostics(list, undefined, [rule]);
    expect([r.unexpectedFailures.length, r.missingRequired.length]).toEqual([unexpected, missing]);
  });
  it('맞은 오류에 표시하고, 넓은 허용과 필수가 겹치면 둘 다 채우며, 받은 목록은 바꾸지 않는다', () => {
    const list = [http(403), http(404)];
    const r = evaluateDiagnostics(list, undefined, [{ kind: 'http', status: '4xx' }, { kind: 'http', status: 403, required: true }]);
    expect(r.diagnostics.map((d) => [d.expected, d.required])).toEqual([[true, true], [true, undefined]]);
    expect([r.missingRequired, r.unexpectedFailures]).toEqual([[], []]);
    expect(list[0]).not.toHaveProperty('expected');
    // 예전 표시는 지금 규칙으로 다시 판정한다
    expect(evaluateDiagnostics(r.diagnostics).unexpectedFailures).toHaveLength(2);
  });
});

describe('규칙 대조', () => {
  it.each<[string, ExpectedErrorRule, Diagnostic, boolean]>([
    ['대소문자', { kind: 'http', pattern: '/API/Admin' }, http(403), true],
    ['범위 4xx', { kind: 'http', status: '4xx' }, http(499), true],
    ['범위 밖', { kind: 'http', status: '4xx' }, http(500), false],
    ['5xx', { kind: 'http', status: '5xx' }, http(599), true],
    ['쿼리가 있는 주소', { kind: 'http', pattern: '/api/admin' }, http(403, '/api/admin?tab=1'), true],
    ['쿼리까지 적은 규칙', { kind: 'http', pattern: '/api/admin?tab=1' }, http(403, '/api/admin?tab=1&x=2'), true],
    ['쿼리 안에만 있는 경로', { kind: 'http', pattern: '/api/admin' }, http(403, '/login?next=/api/admin'), false],
    ['호스트에만 있는 글자', { kind: 'http', pattern: '/a.test' }, http(403), false],
    ['주소 전체', { kind: 'http', pattern: 'http://a.test/api' }, http(403), true],
    ['/는 첫 화면만', { kind: 'http', pattern: '/' }, http(403), false],
    ['/와 첫 화면', { kind: 'http', pattern: '/' }, http(403, '/?a=1'), true],
    ['한글 경로', { kind: 'http', pattern: '/관리/목록' }, http(403, `/${encodeURIComponent('관리')}/${encodeURIComponent('목록')}`), true],
    ['정규식 문자는 글자 그대로', { kind: 'console', pattern: 'a.c(' }, log('abc('), false],
    ['공백 차이', { kind: 'console', pattern: '저장 실패' }, log('저장\n  실패 #3'), true],
    ['다른 종류', { kind: 'console', pattern: 'x' }, crash('x'), false],
    ['가린 자리', { kind: 'console', pattern: `키 ${MASK} 만료` }, log('키 abcd1234 만료'), true],
    ['가린 자리 뒤가 다름', { kind: 'console', pattern: `키 ${MASK} 만료` }, log('키 abcd1234 오류'), false],
  ])('%s', (_n, rule, d, want) => { expect(matchesRule(rule, d)).toBe(want); });
});

describe('규칙 검사', () => {
  it('값을 정리해 항목 순서까지 일정하게 돌려준다', () => {
    expect(JSON.stringify(parseExpectedErrors([{ required: false, pattern: '  /a \n b ', status: 403, kind: 'http' }, { required: true, kind: 'console', pattern: ' ' }]))).toBe('[{"kind":"http","status":403,"pattern":"/a b"},{"kind":"console","required":true}]');
  });
  it.each<[string, unknown, RegExp]>([
    ['배열이 아님', {}, /형식/], ['null 항목', [null], /1번.*형식/], ['모르는 종류', [{ kind: 'slow' }], /종류/], ['콘솔의 상태 코드', [{ kind: 'console', status: 403 }], /HTTP 규칙에만/],
    ['399', [{ kind: 'http', status: 399 }], /400~599/], ['600', [{ kind: 'http', status: 600 }], /400~599/], ['소수', [{ kind: 'http', status: 403.5 }], /400~599/], ['문자 코드', [{ kind: 'http', status: '403' }], /400~599/], ['3xx', [{ kind: 'http', status: '3xx' }], /400~599/],
    ['긴 패턴', [{ kind: 'http', pattern: 'a'.repeat(201) }], /200자/], ['많은 규칙', Array.from({ length: 21 }, (_, i) => ({ kind: 'http', status: 400 + i })), /20개/],
    ['중복', [{ kind: 'http', status: 403, pattern: '/A' }, { kind: 'http', status: 403, pattern: '/a', required: true }], /2번.*이미/], ['필수의 형식', [{ kind: 'http', required: 1 }], /필수/], ['모르는 항목', [{ kind: 'http', x: 1 }], /알 수 없는/],
    ['가림뿐인 패턴', [{ kind: 'console', pattern: MASK }], /가려진/], ['쿼리의 토큰', [{ kind: 'http', pattern: '/a?token=abc' }], /토큰/], ['Bearer', [{ kind: 'console', pattern: 'Bearer abcdef' }], /토큰/],
  ])('%s은(는) 거부한다', (_n, input, why) => { expect(() => parseExpectedErrors(input)).toThrow(why); });
});

describe('리포트의 오류로 만든 규칙', () => {
  it('HTTP는 정확한 상태 코드와 쿼리·해시를 뺀 경로다', () => {
    expect(ruleFromDiagnostic(http(403, '/api/admin?token=***&q=1#x'))).toEqual({ kind: 'http', status: 403, pattern: '/api/admin' });
    expect(ruleFromDiagnostic(http(403, `/${encodeURIComponent('관리')}`)).pattern).toBe('/관리');
    const root = ruleFromDiagnostic(http(403, '/'));
    expect([matchesRule(root, http(403, '/')), matchesRule(root, http(403, '/api'))]).toEqual([true, false]);
  });
  it.each([
    ['조회 실패 /api/me?token=abcd1234#k 확인', 'abcd1234'], ['로그인 실패 password: hunter2 다시 시도', 'hunter2'], ['거절 Authorization: Basic dXNlcjpwYXNz 오류', 'dXNlcjpwYXNz'],
    ['세션 a8Fk29dKq0Zx81LmPq77 이(가) 만료됨', 'a8Fk29dKq0Zx81LmPq77'], ['응답 {"accessToken":"zzz999"} 처리 못함', 'zzz999'], ['키 sk-abcdefgh12345 거절됨', 'abcdefgh12345'],
  ])('비밀은 빼고, 같은 문구에 다른 값이 와도 맞는다: %s', (message, secret) => {
    const d = log(redactText(message));
    const rule = ruleFromDiagnostic(d);
    expect(JSON.stringify(rule)).not.toContain(secret);
    expect(matchesRule(rule, d)).toBe(true);
    expect(matchesRule(rule, log(message.replace(secret, 'other5678')))).toBe(true);
    expect(matchesRule(rule, log('전혀 다른 문구'))).toBe(false);
  });
  it('화면에 입력한 비밀번호가 가려진 채 저장된 문구도 가리기 전의 문구에 맞는다', () => {
    const rule = ruleFromDiagnostic(log(`비밀번호 ${MASK} 이(가) 틀렸습니다`));
    expect(matchesRule(rule, log('비밀번호 hunter2 이(가) 틀렸습니다'))).toBe(true);
  });
  it('긴 문구는 앞부분만 쓰고 잘린 가림 표시나 생략 안내를 남기지 않는다', () => {
    const long = `${'가'.repeat(196)}${MASK}뒤`;
    const rule = ruleFromDiagnostic(log(long));
    expect(rule.pattern).toBe('가'.repeat(196));
    expect(ruleFromDiagnostic(log('짧은 앞부분… (300자 생략)')).pattern).toBe('짧은 앞부분');
  });
  it.each([undefined, '', '/api/admin', 'http://', '깨짐'])('주소가 %j인 HTTP 기록은 이유를 한국어로 알린다', (url) => {
    const { url: _u, ...rest } = http(403);
    expect(() => ruleFromDiagnostic({ ...rest, ...(url === undefined ? {} : { url }) })).toThrow(/주소.*손상.*직접 등록/);
  });
  it('외부 오류, 판정에서 뺀 기록, 이미 맞은 오류, 거의 가려진 문구로는 만들지 않는다', () => {
    for (const d of [http(403, '/x', { firstParty: false }), log('a', { exempt: 'browser_message' }), http(403, '/x', { expected: true }), { ...log('느림'), kind: 'slow' as const }, log(`${MASK} !`)]) expect(() => ruleFromDiagnostic(d)).toThrow();
  });
});

describe('회귀 비교와 예상 오류', () => {
  const ok = { expected: true as const };
  const cors = log("Access to fetch at 'http://b.test/a' has been blocked by CORS policy", { exempt: 'browser_message' });
  it.each<[string, Diagnostic[], Diagnostic[], number[], number[]]>([
    ['예상한 403은 새 오류가 아니다', [http(403, '/a', ok), http(404)], [], [1], [1, 0, 0]],
    ['예전 기록의 403이 예상 오류가 되면 사라진 오류도 아니다', [http(403, '/a', ok)], [http(403, '/a')], [], [0, 0, 0]],
    ['규칙을 지워 다시 실패해도 새 오류가 아니다', [http(403, '/a')], [http(403, '/a', ok)], [], [0, 1, 0]],
    ['예상 오류가 나지 않은 것은 사라진 오류가 아니다', [], [http(403, '/a', ok)], [], [0, 0, 0]],
    ['브라우저 문구는 새 오류가 아니다', [cors, http(404)], [], [1], [1, 0, 0]],
    ['브라우저 문구가 나지 않아도 사라진 오류가 아니다', [], [cors], [], [0, 0, 0]],
    ['표시가 없던 예전 기록의 문구가 계속 나면 사라진 오류가 아니다', [cors], [log(cors.message)], [], [0, 0, 0]],
    ['표시가 있던 문구가 표시 없이 나도 새 오류가 아니다', [log(cors.message)], [cors], [], [0, 1, 0]],
    ['표시가 없던 예전 문구가 정말 나지 않으면 사라진 오류다', [], [log(cors.message)], [], [0, 0, 1]],
    ['자동 요청은 비교하지 않는다', [http(404, '/favicon.ico', { exempt: 'auto_request' })], [], [], [0, 0, 0]],
  ])('%s', (_n, now, before, fresh, kinds) => {
    const r = diffErrors(now, before);
    expect([r.fresh, [r.freshKinds, r.keptKinds, r.goneKinds]]).toEqual([fresh, kinds]);
  });
});

describe('qa-spec.md의 예상 오류', () => {
  const c = (code: string, expectedErrors?: ExpectedErrorRule[]): QaCase => ({ code, title: '제목', steps: '', expected: '', path: '', enabled: true, ...(expectedErrors ? { expectedErrors } : {}) });
  const read = (...lines: string[]) => parseQaSpec(['- [x] TC-01: 제목', ...lines].join('\n'));
  it('특수문자, 괄호, (필수), 따옴표, 숫자로 시작하는 패턴까지 왕복한다', () => {
    const patterns = ['/api/admin', '/a (필수)', '(필수)', '/a(1)', '403 foo', '"따옴표" \\ 역슬래시', '없음', 'HTTP 403', '<br>', '| * _ # `', `토큰 ${MASK} 만료`, 'a: b', '끝 (허용)', '/a"b'];
    const rules = parseExpectedErrors(patterns.flatMap((pattern, i): ExpectedErrorRule[] => [{ kind: (['http', 'console', 'pageerror'] as const)[i % 3]!, pattern, ...(i % 2 ? { required: true } : {}) }]).concat({ kind: 'http', status: 403, pattern: '/x', required: true }, { kind: 'http', status: '4xx' }, { kind: 'http', status: 500, pattern: '404 다음' }, { kind: 'http' }, { kind: 'console', required: true }));
    const spec = { title: 't', url: 'http://a/', suites: [{ name: 's', cases: [c('TC-01', rules), c('TC-02', []), c('TC-03')] }] };
    const md = serializeQaSpec(spec);
    expect(md).toContain('  - 예상 오류: HTTP 403 /x (필수)\n');
    expect(md.match(/예상 오류: 없음$/gm)).toHaveLength(1);
    expect(parseQaSpec(md)).toEqual(spec);
  });
  it('영문 접미사처럼 보이는 패턴도 왕복한다', () => {
    const rules = parseExpectedErrors(['/a (required)', '(Required)', '/a(allowed)', '끝 (ALLOWED)'].flatMap((pattern): ExpectedErrorRule[] => [{ kind: 'http', status: 403, pattern }, { kind: 'console', pattern, required: true }]));
    const spec = { title: 't', url: 'http://a/', suites: [{ name: 's', cases: [c('TC-01', rules)] }] };
    const md = serializeQaSpec(spec);
    expect(md).toContain('  - 예상 오류: Console "/a (required)" (필수)\n');
    expect(parseQaSpec(md)).toEqual(spec);
  });
  it('줄이 없으면 규칙을 모르는 것이고, 없음이면 비운 것이다', () => {
    expect(read('  - 경로: /a').suites[0]!.cases[0]).not.toHaveProperty('expectedErrors');
    expect(read('  - 예상 오류: 없음').suites[0]!.cases[0]!.expectedErrors).toEqual([]);
  });
  it('손으로 쓴 표현을 받아들인다', () => {
    expect(read('\t- 예상 오류: http 4XX (허용)', '  * 예상오류: 콘솔 저장 실패(필수)', '  - 예상 오류: 미처리 예외').suites[0]!.cases[0]!.expectedErrors).toEqual([{ kind: 'http', status: '4xx' }, { kind: 'console', pattern: '저장 실패', required: true }, { kind: 'pageerror' }]);
  });
  it('영문 접미사를 대소문자와 상관없이 읽고, 따옴표 안의 것은 패턴으로 둔다', () => {
    const one = (line: string) => read(`  - expected error: ${line}`).suites[0]!.cases[0]!.expectedErrors;
    for (const mode of ['(required)', '(Required)', '(REQUIRED)', '(필수)']) expect(one(`http 403 /a ${mode}`)).toEqual([{ kind: 'http', status: 403, pattern: '/a', required: true }]);
    for (const mode of ['(allowed)', '(Allowed)', '(허용)']) expect(one(`CONSOLE "저장 실패"${mode}`)).toEqual([{ kind: 'console', pattern: '저장 실패' }]);
    expect(one('pageerror (Required)')).toEqual([{ kind: 'pageerror', required: true }]);
    expect(one('console "a (required)" (allowed)')).toEqual([{ kind: 'console', pattern: 'a (required)' }]);
    expect(one('console "a (allowed)" (required)')).toEqual([{ kind: 'console', pattern: 'a (allowed)', required: true }]);
  });
  it.each([
    ['  - 예상 오류:', /2번째 줄/], ['  - 예상 오류: 로그인 실패', /HTTP 403/], ['  - 예상 오류: HTTP 200 /a', /400~599/], ['  - 예상 오류: HTTP 9999', /400~599/], ['  - 예상 오류: Console "안 닫힘', /2번째 줄/], ['  - 예상 오류: HTTP 403 "/a" 뒤', /2번째 줄/],
    ['  - 예상 오류: HTTP 403 /a\n  - 예상 오류: HTTP 403 /a (필수)', /이미/], ['  - 예상 오류: 없음\n  - 예상 오류: HTTP', /함께/],
  ])('틀린 줄은 이유를 남기고 규칙으로 읽지 않는다: %j', (line, why) => {
    const spec = read(...line.split('\n'));
    expect(spec.problems?.join()).toMatch(why);
    expect(spec.suites[0]!.cases[0]!.expectedErrors).toBeUndefined();
  });
  it('캐시를 가리는 해시는 규칙과 상관없다', () => { expect(specHash(c('a', [{ kind: 'http' }]))).toBe(specHash(c('a'))); });
});
