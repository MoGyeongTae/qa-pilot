import { describe, expect, it } from 'vitest';
import { hasSecretNote, parseQaSpec, serializeQaSpec, type QaCase, type SessionChoice } from '../src/index.js';

const qa = (code: string, session?: SessionChoice): QaCase => ({ code, title: '확인', steps: '', expected: '', path: '', enabled: true, ...(session ? { session } : {}) });
const roundTrip = (cases: QaCase[]) => parseQaSpec(serializeQaSpec({ title: 'a', url: 'http://a/', suites: [{ name: '기본', cases }] }));
const read = (line: string) => parseQaSpec(`## 기본\n- [x] TC-01: 확인\n${line}`);

describe('qa-spec.md의 세션 줄', () => {
  it('지정한 세션을 그대로 되읽는다. 이름이 예약된 말이나 특수한 글자여도 뜻이 바뀌지 않는다', () => {
    const cases = [qa('TC-01', { kind: 'current' }), qa('TC-02', { kind: 'guest' }), ...['판매자', '비로그인', '현재 선택된 세션', '따옴표 " 와 \\', '운영(KR) - [x] TC-09: 가짜'].map((name, i) => qa(`TC-1${i}`, { kind: 'profile', name }))];
    const spec = roundTrip(cases);
    expect(spec.problems).toBeUndefined();
    expect(spec.suites[0]!.cases).toEqual(cases);
  });
  it('줄이 없으면 지정이 없는 것으로 읽는다', () => {
    expect(roundTrip([qa('TC-01')]).suites[0]!.cases[0]).not.toHaveProperty('session');
    expect(serializeQaSpec({ title: 'a', url: '', suites: [{ name: 's', cases: [qa('TC-01')] }] })).not.toContain('세션');
  });
  it('손으로 쓴 줄도 읽는다', () => {
    expect(read('  - 세션: 판매자').suites[0]!.cases[0]!.session).toEqual({ kind: 'profile', name: '판매자' });
    expect(read('  - session: guest').suites[0]!.cases[0]!.session).toEqual({ kind: 'guest' });
  });
  it.each(['현재 선택된 세션', '현재 선택된 세션 사용', '현재 세션 사용', 'current'])('화면의 말로 적어도 고른 세션을 쓴다: %s', (text) => {
    expect(read(`  - 세션: ${text}`).suites[0]!.cases[0]!.session).toEqual({ kind: 'current' });
    expect(read(`  - 세션: "${text}"`).suites[0]!.cases[0]!.session).toEqual({ kind: 'profile', name: text });
  });
  it.each([['  - 세션:', /한 형식으로/], ['  - 세션: "끝이 없음', /한 형식으로/], ['  - 세션: 판매자\n  - 세션: 관리자', /하나만/]])('읽을 수 없으면 이유를 남긴다: %s', (line, why) => {
    expect(read(line).problems).toEqual([expect.stringMatching(why)]);
  });
  it('케이스보다 먼저 나온 줄은 무시하지 않고 알린다', () => {
    expect(parseQaSpec('## 기본\n  - 세션: 판매자\n- TC-01: 확인').problems).toHaveLength(1);
  });
});

describe('hasSecretNote', () => {
  it.each([
    '비밀번호: abcd', '비밀번호=1234', 'pw: qwer', 'PW 1234', '비번 qwer1234!', '비밀번호는 test1234', 'password hunter22', '비밀번호：전각콜론', 'token=abc', 'API Key: x', 'otp 123456',
    'Bearer abcdefg.hij', 'sk-abcdefghijk123', 'ghp_abcdefghijklmnop1234', 'eyJhbGciOi.eyJzdWIi.c2ln', 'a1b2c3d4e5f6a7b8c9d0e1f2', 'https://user:pass@a.example', 'https://a.example/?token=abc',
  ])('막는다: %s', (text) => expect(hasSecretNote(text)).toBe(true));
  it.each([
    '실결제 주의', '비밀번호 변경 테스트', '비밀번호 5회 오류 계정', '비밀번호 90일 만료', '토큰 만료 테스트', '토큰 401 확인', 'A사 테스트 계정', '운영(KR)', 'CS 매니저', 'OTP 사용 계정', 'SPWA 1234', '카드: 실결제', '구독 회원 (2027-01-01 만료)', '세션: 관리자', 'password reset test',
  ])('막지 않는다: %s', (text) => expect(hasSecretNote(text)).toBe(false));
});
