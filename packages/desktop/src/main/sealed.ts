import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { decrypt, encrypt } from './crypto';
import { codeOf } from './files';

/** OS 암호화로 감싼 파일 하나를 읽고 쓴다. 로그인 세션과 인증 헤더가 함께 쓴다. */

const VERSION = 1;
interface Envelope { version: number; cipher: 'safeStorage'; /** 저장한 시각(ms) */ savedAt: number; data: string }
/** 상태마다 화면에 보일 말. 파일의 내용이나 경로는 넣지 않는다. */
export interface SealedNotes { unreadable(e: unknown): string; newer: string; locked: string; cannotEncrypt: string; notVerified: string; notSaved(code: string): string }
export type Sealed = { status: 'none' } | { status: 'damaged' } | { status: 'unavailable'; note: string } | { status: 'ready'; at: number; text: string };

/** JSON.parse의 오류 문구에는 읽던 내용이 들어 있으므로 밖으로 던지지 않는다. */
export function parse(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

export async function readSealed(file: string, notes: SealedNotes): Promise<Sealed> {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    return codeOf(e) === 'ENOENT' ? { status: 'none' } : { status: 'unavailable', note: notes.unreadable(e) };
  }
  const e = parse(raw) as Partial<Envelope> | null | undefined;
  if (typeof e?.version === 'number' && e.version > VERSION) return { status: 'unavailable', note: notes.newer };
  if (e?.version !== VERSION || e.cipher !== 'safeStorage' || typeof e.savedAt !== 'number' || typeof e.data !== 'string' || !e.data) return { status: 'damaged' };
  const data = Buffer.from(e.data, 'base64');
  if (!(await encrypt('확인'))) return { status: 'unavailable', note: notes.locked };
  const opened = await decrypt(data);
  if ('problem' in opened) return opened.problem === 'locked' ? { status: 'unavailable', note: notes.locked } : { status: 'damaged' };
  return { status: 'ready', at: e.savedAt, text: opened.text };
}

/** 임시 파일을 복호화해 확인한 뒤에만 기존 파일과 바꾸고, 바꾼 파일도 다시 읽어 확인한다. 실패하면 기존 파일은 그대로다. same은 다시 읽은 글이 저장하려던 것인지다. */
export async function writeSealed(file: string, text: string, at: number, notes: SealedNotes, same: (read: string) => boolean): Promise<void> {
  const data = await encrypt(text);
  if (!data) throw new Error(notes.cannotEncrypt);
  const tmp = `${file}.tmp`;
  const verify = async (path: string) => {
    const r = await readSealed(path, notes);
    if (r.status !== 'ready' || r.at !== at || !same(r.text)) throw new Error(notes.notVerified);
  };
  try {
    mkdirSync(dirname(file), { recursive: true });
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeFileSync(fd, JSON.stringify({ version: VERSION, cipher: 'safeStorage', savedAt: at, data: data.toString('base64') } satisfies Envelope));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    await verify(tmp);
    renameSync(tmp, file);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* 암호문이라 남아도 되고, 다음에 지운다 */ }
    throw (e as NodeJS.ErrnoException).code ? new Error(notes.notSaved(codeOf(e))) : e;
  }
  await verify(file);
}
