import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { checkAuthHeader, MAX_AUTH_HEADERS } from '@qa-pilot/core';
import type { SessionStatus } from '../shared/api';
import { codeOf, remove, stat } from './files';
import { parse, readSealed, writeSealed, type SealedNotes } from './sealed';

/** 인증 헤더 하나. 저장 시각은 헤더마다 따로라, 하나를 바꿔도 다른 헤더의 기한이 늘지 않는다. */
export interface AuthHeader { name: string; value: string; savedAt: number }
/** 값을 뺀 인증 헤더의 상태 */
export interface HeadersView { status: SessionStatus; items: { name: string; at: number }[]; note: string | null; expiresAt?: number }

export const HEADERS = 'headers.enc';
const KEEP = '저장된 인증 헤더는 지우지 않았습니다.';
export const HEADERS_DAMAGED = '저장된 인증 헤더를 복호화할 수 없습니다. 인증 헤더를 모두 삭제한 뒤 다시 등록해 주세요.';
export const HEADERS_NOTES: SealedNotes = {
  unreadable: (e) => `인증 헤더 파일을 읽지 못했습니다(${codeOf(e)}). ${KEEP} 파일을 사용하는 다른 프로그램을 닫고 다시 시도해 주세요.`,
  newer: `더 새로운 버전의 앱에서 저장한 인증 헤더라 열 수 없습니다. ${KEEP} 앱을 업데이트해 주세요.`,
  locked: `OS의 암호화 저장소(키체인·키링)를 지금 사용할 수 없어 저장된 인증 헤더를 열지 못했습니다. ${KEEP} 잠금을 풀고 앱을 다시 시작해 주세요.`,
  cannotEncrypt: '이 PC에서 암호화 저장을 사용할 수 없어 인증 헤더를 저장할 수 없습니다. OS의 키체인·키링을 켜고 앱을 다시 시작해 주세요.',
  notVerified: '저장한 인증 헤더를 다시 읽어 확인하지 못했습니다.',
  notSaved: (code) => `인증 헤더를 저장하지 못했습니다(${code}). 기존 인증 헤더는 그대로입니다.`,
};
export const headersExpired = (names: string[]) => `인증 헤더의 보관 기한이 지났습니다: ${names.join(', ')}. ${KEEP} 새 값으로 교체하거나 삭제해 주세요. 설정에서 기한을 늘리면 다시 쓸 수 있습니다.`;
export const headersInFuture = (names: string[]) => `인증 헤더를 저장한 시각이 이 PC의 시계보다 늦어 보관 기한을 확인할 수 없습니다: ${names.join(', ')}. ${KEEP} PC의 날짜와 시간을 확인하거나 새 값으로 교체해 주세요.`;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** 저장된 목록이 저장할 때의 규칙에 모두 맞을 때만 쓴다. 하나라도 틀리면 다른 것도 쓰지 않는다. */
function listOf(value: unknown): AuthHeader[] | null {
  if (!Array.isArray(value) || !value.length || value.length > MAX_AUTH_HEADERS) return null;
  const out: AuthHeader[] = [];
  for (const h of value as Partial<AuthHeader>[]) {
    if (typeof h?.name !== 'string' || typeof h.value !== 'string' || !Number.isFinite(h.savedAt) || out.some((x) => same(x.name, h.name!))) return null;
    try {
      const checked = checkAuthHeader(h.name, h.value);
      if (checked.name !== h.name || checked.value !== h.value) return null;
    } catch {
      return null;
    }
    out.push({ name: h.name, value: h.value, savedAt: h.savedAt! });
  }
  return out;
}

/** 한 폴더의 인증 헤더 파일. 이름도 암호화한다. 잠금은 부르는 쪽(SessionStore)이 한다. */
export class HeadersFile {
  private readonly file: string;
  constructor(dir: string) { this.file = join(dir, HEADERS); }

  async open(): Promise<{ view: HeadersView; headers: AuthHeader[] }> {
    try { rmSync(`${this.file}.tmp`, { force: true }); } catch { /* 암호문이다 */ }
    const r = await readSealed(this.file, HEADERS_NOTES);
    const none = (status: SessionStatus, note: string | null) => ({ view: { status, items: [], note }, headers: [] });
    if (r.status === 'none') return none('none', null);
    if (r.status === 'unavailable') return none('unavailable', r.note);
    const headers = r.status === 'ready' ? listOf(parse(r.text)) : null;
    if (!headers) return none('damaged', HEADERS_DAMAGED);
    return { view: { status: 'ready', items: headers.map((h) => ({ name: h.name, at: h.savedAt })), note: null }, headers };
  }
  /** 고치기 전에 읽는다. 읽을 수 없으면 다른 헤더를 조용히 버리지 않도록 던진다. */
  private async forEdit(): Promise<AuthHeader[]> {
    const { view, headers } = await this.open();
    if (view.status === 'damaged' || view.status === 'unavailable') throw new Error(view.note!);
    return headers;
  }
  private write(headers: AuthHeader[]): Promise<void> {
    const text = JSON.stringify(headers);
    return writeSealed(this.file, text, Date.now(), HEADERS_NOTES, (read) => read === text);
  }
  async add(rawName: string, rawValue: string): Promise<void> {
    const { name, value } = checkAuthHeader(rawName, rawValue);
    const headers = await this.forEdit();
    if (headers.some((h) => same(h.name, name))) throw new Error('같은 이름의 헤더가 이미 있습니다. 대소문자만 다른 이름도 같은 이름으로 봅니다. 값을 바꾸려면 [새 값으로 교체]를 눌러 주세요.');
    if (headers.length >= MAX_AUTH_HEADERS) throw new Error(`인증 헤더는 세션과 환경마다 ${MAX_AUTH_HEADERS}개까지 등록할 수 있습니다.`);
    await this.write([...headers, { name, value, savedAt: Date.now() }]);
  }
  async replace(name: string, rawValue: string): Promise<void> {
    const { value } = checkAuthHeader(name, rawValue);
    const headers = await this.forEdit();
    this.assertHas(headers, name);
    await this.write(headers.map((h) => (same(h.name, name) ? { name: h.name, value, savedAt: Date.now() } : h)));
  }
  /** 마지막 하나를 지우면 파일도 지운다. 못 지웠으면 오류 코드를 돌려준다. */
  async delete(name: string): Promise<string | null> {
    const headers = await this.forEdit();
    this.assertHas(headers, name);
    const left = headers.filter((h) => !same(h.name, name));
    if (!left.length) return this.clear();
    await this.write(left);
    return null;
  }
  private assertHas(headers: AuthHeader[], name: string) {
    if (!headers.some((h) => same(h.name, name))) throw new Error('인증 헤더를 찾을 수 없습니다. 이미 삭제되었을 수 있습니다.');
  }
  clear(): string | null { return remove(`${this.file}.tmp`) ?? remove(this.file); }
  /** 파일이 바뀌었는지 비교할 값 */
  signature(): string { const s = stat(this.file); return !s ? '-' : 'mtimeMs' in s ? [s.mtimeMs, s.ctimeMs, s.size, s.ino].join(':') : codeOf(s); }
  exists(): boolean { return stat(this.file) !== null; }
}
