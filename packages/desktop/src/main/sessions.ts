import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync, type Stats } from 'node:fs';
import { join, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseStorageState, type EnvKind, type StorageState } from '@qa-pilot/core';
import { safeStorage } from 'electron';
import { ENV_KINDS, type SessionStatus } from '../shared/api';

/** 세션 하나를 가리키는 이름. 세션을 더 나눌 때는 여기에 항목을 더하고 segments만 고친다. */
export interface SessionKey { siteId: number; kind: EnvKind }
/** 화면에 보일 상태. 쿠키나 토큰은 들어 있지 않다. note는 문제가 있을 때의 안내다. */
export interface SessionView { status: SessionStatus; at: number | null; note: string | null }

export const SESSION_DAMAGED = '저장된 로그인 세션을 복호화할 수 없습니다. 세션을 삭제하거나 다시 로그인해 주세요.';
const KEEP = '저장된 세션은 지우지 않았습니다.';
export const SESSION_LOCKED = `OS의 암호화 저장소(키체인·키링)를 지금 사용할 수 없어 저장된 로그인 세션을 열지 못했습니다. ${KEEP} 잠금을 풀고 앱을 다시 시작해 주세요.`;
const NEWER = `더 새로운 버전의 앱에서 저장한 로그인 세션이라 열 수 없습니다. ${KEEP} 앱을 업데이트해 주세요.`;
const UNCHECKED = '로그인 세션을 아직 확인하지 못했습니다.';
const LEFTOVER = '암호화하지 않은 예전 세션 파일을 아직 지우지 못했습니다. 다음에 다시 지웁니다.';
const BROKEN_LEFTOVER = '읽을 수 없는 예전 세션 파일이 암호화되지 않은 채 남아 있습니다. 다시 로그인하거나 세션을 삭제하면 지워집니다.';
const CANNOT_ENCRYPT = '이 PC에서 암호화 저장을 사용할 수 없어 로그인 세션을 저장할 수 없습니다. OS의 키체인·키링을 켜고 앱을 다시 시작해 주세요.';
const unreadable = (e: unknown) => `로그인 세션 파일을 읽지 못했습니다(${codeOf(e)}). ${KEEP} 파일을 사용하는 다른 프로그램을 닫고 다시 시도해 주세요.`;
const notRemoved = (code: string) => `로그인 세션 파일을 모두 지우지 못했습니다(${code}). 파일을 사용하는 다른 프로그램을 닫고 다시 삭제해 주세요.`;

/** 파일 오류의 원문에는 사용자 폴더의 경로가 들어 있어 코드만 쓴다. */
const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code ?? '알 수 없는 오류';
const VERSION = 1;
interface Envelope { version: number; cipher: 'safeStorage'; /** 로그인한 시각(ms) */ savedAt: number; data: string }

/** 이전 버전의 평문 파일과, 그것을 쓰다 만 임시 파일 */
const PLAIN = ['storageState.json', 'storageState.json.tmp'] as const;
const ENCRYPTED = 'storageState.enc';

type Stored = { status: 'none' } | { status: 'damaged' } | { status: 'unavailable'; note: string } | { status: 'ready'; at: number; state: StorageState };
type Plain = { file: string; at: number } & ({ status: 'ready'; state: StorageState } | { status: 'damaged' } | { status: 'unavailable'; note: string });

/**
 * 로그인 세션을 OS 암호화로 감싸 보관한다. 평문은 메모리에만 있고 파일이나 renderer로 나가지 않는다.
 * 이전 버전이 남긴 평문 파일은 처음 볼 때 암호화 파일로 옮긴다. 손상된 파일은 스스로 지우지 않는다.
 */
export class SessionStore {
  private queue = new Map<string, Promise<unknown>>();
  /** 확인한 상태와 그때의 파일. 파일이 그대로면 다시 복호화하지 않는다. */
  private seen = new Map<string, { files: string; view: SessionView }>();
  private retry: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  /** @param onChange 기다리던 평문 삭제가 나중에 끝나 상태가 바뀌었을 때 부른다. */
  constructor(private dataDir: string, private onChange: () => void = () => {}) {}
  private get root() { return join(this.dataDir, 'sessions'); }

  // ── 이름과 경로 ──
  private segments({ siteId, kind }: SessionKey): string[] {
    if (!Number.isSafeInteger(siteId) || siteId <= 0 || !ENV_KINDS.includes(kind)) throw new Error('잘못된 세션 이름입니다.');
    return [String(siteId), kind];
  }
  private dir(key: SessionKey): string {
    const dir = join(this.root, ...this.segments(key));
    if (!dir.startsWith(this.root + sep)) throw new Error('잘못된 세션 이름입니다.');
    return dir;
  }
  /** 한 사이트의 세션이 모두 들어 있는 폴더 */
  private siteDir(siteId: number): string { return join(this.root, this.segments({ siteId, kind: ENV_KINDS[0]! })[0]!); }
  /** 폴더에 있는 세션 전부. 등록되지 않은 사이트의 것도 평문으로 남기지 않으려고 폴더를 본다. */
  private stored(): SessionKey[] {
    return list(this.root).filter((s) => /^[1-9]\d{0,14}$/.test(s)).flatMap((s) => {
      const kinds = list(join(this.root, s));
      return ENV_KINDS.filter((k) => kinds.includes(k)).map((kind) => ({ siteId: Number(s), kind }));
    });
  }

  /** 같은 세션에 대한 작업은 차례로 한다. 여러 세션을 함께 잡을 때도 순서가 같아 서로 기다리지 않는다. */
  private lock<T>(keys: SessionKey[], work: () => T | Promise<T>): Promise<T> {
    const ids = [...new Set(keys.map((k) => this.dir(k)))];
    const run = Promise.all(ids.map((id) => this.queue.get(id))).then(work);
    const settled = run.then(() => {}, () => {});
    for (const id of ids) this.queue.set(id, settled);
    void settled.then(() => { for (const id of ids) if (this.queue.get(id) === settled) this.queue.delete(id); });
    return run;
  }

  // ── 암호화 ──
  private async encrypt(text: string): Promise<Buffer | null> {
    try {
      if (!(await safeStorage.isAsyncEncryptionAvailable())) return null;
      // 키링이 없는 Linux에서는 누구나 아는 고정 키(v10)로 암호화하면서도 사용할 수 있다고 답한다. 평문과 다름없으므로 쓰지 않는다.
      const linux = process.platform === 'linux';
      if (linux && ['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend())) return null;
      const data = await safeStorage.encryptStringAsync(text);
      return linux && tag(data) === 'v10' ? null : data;
    } catch {
      return null;
    }
  }
  /** 로그인 창을 열기 전에 부른다. 저장할 수 없으면 이유를 던진다. */
  async assertWritable(): Promise<void> {
    const data = await this.encrypt('확인');
    if (!data || (await safeStorage.decryptStringAsync(data).then((r) => r.result, () => null)) !== '확인') throw new Error(CANNOT_ENCRYPT);
  }
  private async read(file: string): Promise<Stored> {
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (e) {
      return codeOf(e) === 'ENOENT' ? { status: 'none' } : { status: 'unavailable', note: unreadable(e) };
    }
    const e = parse(raw) as Partial<Envelope> | null | undefined;
    if (typeof e?.version === 'number' && e.version > VERSION) return { status: 'unavailable', note: NEWER };
    if (e?.version !== VERSION || e.cipher !== 'safeStorage' || typeof e.savedAt !== 'number' || typeof e.data !== 'string' || !e.data) return { status: 'damaged' };
    const data = Buffer.from(e.data, 'base64');
    const probe = await this.encrypt('확인');
    if (!probe) return { status: 'unavailable', note: SESSION_LOCKED };
    let text: string;
    try {
      text = (await safeStorage.decryptStringAsync(data)).result;
    } catch (err) {
      // 파일을 암호화한 키를 지금 얻지 못한 것과, 키는 있는데 내용이 맞지 않는 것을 구분한다.
      const otherKey = /^v\d\d$/.test(tag(data)) && /^v\d\d$/.test(tag(probe)) && tag(data) !== tag(probe);
      return otherKey || /temporarily unavailable/.test((err as Error).message) ? { status: 'unavailable', note: SESSION_LOCKED } : { status: 'damaged' };
    }
    const state = parseStorageState(parse(text));
    return state ? { status: 'ready', at: e.savedAt, state } : { status: 'damaged' };
  }

  /** 임시 파일을 복호화해 확인한 뒤에만 기존 파일과 바꾸고, 바꾼 파일도 다시 읽어 확인한다. 실패하면 기존 파일은 그대로다. */
  private async write(dir: string, state: StorageState, at: number): Promise<void> {
    const text = JSON.stringify(state);
    const data = await this.encrypt(text);
    if (!data) throw new Error(CANNOT_ENCRYPT);
    const file = join(dir, ENCRYPTED);
    const tmp = `${file}.tmp`;
    const verify = async (path: string) => {
      const r = await this.read(path);
      if (r.status !== 'ready' || r.at !== at || !isDeepStrictEqual(r.state, JSON.parse(text))) throw new Error('저장한 로그인 세션을 다시 읽어 확인하지 못했습니다.');
    };
    try {
      mkdirSync(dir, { recursive: true });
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
      throw (e as NodeJS.ErrnoException).code ? new Error(`로그인 세션을 저장하지 못했습니다(${codeOf(e)}). 기존 세션은 그대로입니다.`) : e;
    }
    await verify(file);
  }

  // ── 읽기와 이전 ──
  private plains(dir: string): Plain[] {
    return PLAIN.flatMap((name): Plain[] => {
      const file = join(dir, name);
      const s = stat(file);
      if (!s) return [];
      if (!('mtimeMs' in s)) return [{ file, at: Infinity, status: 'unavailable', note: unreadable(s) }];
      const at = s.mtimeMs;
      try {
        const state = parseStorageState(parse(readFileSync(file, 'utf8')));
        return [{ file, at, ...(state ? { status: 'ready', state } : { status: 'damaged' }) }];
      } catch (e) {
        return codeOf(e) === 'ENOENT' ? [] : [{ file, at, status: 'unavailable', note: unreadable(e) }];
      }
    });
  }

  /**
   * 세션을 읽는다. 평문 파일이 있으면 먼저 암호화 파일로 옮긴다. 어느 단계에서 멈췄어도 다시 부르면 이어서 끝낸다.
   * 암호화 파일이 정상이면 그보다 새로운 평문(이전 버전으로 돌아가 다시 로그인한 것)만 옮기고, 손상됐으면 정상인 평문으로 되살린다.
   */
  private async open(key: SessionKey): Promise<{ view: SessionView; state: StorageState | null }> {
    const dir = this.dir(key);
    const blocked = (status: 'damaged' | 'unavailable', note: string) => ({ view: { status, at: null, note }, state: null });
    try { rmSync(join(dir, `${ENCRYPTED}.tmp`), { force: true }); } catch { /* 암호문이다 */ }
    let current = await this.read(join(dir, ENCRYPTED));
    if (current.status === 'unavailable') return blocked('unavailable', current.note);

    const savedAt = current.status === 'ready' ? current.at : -Infinity;
    // 쓰다 만 임시 파일은 저장된 적이 없는 세션이고 읽을 수도 없으므로 바로 지운다. 지우지 못하면 깨진 평문으로 다룬다.
    const plains = this.plains(dir).filter((p) => !(p.status === 'damaged' && p.file.endsWith('.tmp') && remove(p.file) === null));
    const newer = plains.filter((p) => p.at > savedAt).sort((a, b) => b.at - a.at);
    const locked = newer.find((p) => p.status === 'unavailable');
    if (locked?.status === 'unavailable') return blocked('unavailable', locked.note);
    const source = newer.find((p) => p.status === 'ready');
    if (source?.status === 'ready') {
      if (!(await this.encrypt('확인'))) return blocked('unavailable', SESSION_LOCKED);
      try {
        await this.write(dir, source.state, source.at);
      } catch (e) {
        return blocked('unavailable', `이전 버전의 로그인 세션을 암호화해 옮기지 못했습니다. ${KEEP} ${(e as Error).message}`);
      }
      current = { status: 'ready', at: source.at, state: source.state };
    }
    if (current.status === 'damaged') return blocked('damaged', SESSION_DAMAGED);
    if (current.status === 'none') return plains.length ? blocked('damaged', SESSION_DAMAGED) : { view: { status: 'none', at: null, note: null }, state: null };
    return { view: { status: 'ready', at: current.at, note: this.dropPlains(plains, current.at) }, state: current.state };
  }
  /** 암호화 파일로 옮겼거나 그보다 오래된 평문을 지운다. 지금 세션보다 새로운데 읽을 수 없는 것은 남긴다. 남은 것이 있으면 안내를 돌려준다. */
  private dropPlains(plains: Plain[], at: number): string | null {
    const done = plains.filter((p) => p.status === 'ready' || p.at <= at);
    const kept = done.length < plains.length ? BROKEN_LEFTOVER : null;
    if (!done.length) return kept;
    if (!keySaved(this.dataDir)) {
      this.retryLater();
      return LEFTOVER;
    }
    return done.map(({ file }) => remove(file)).some((e) => e !== null) ? LEFTOVER : kept;
  }
  private retryLater() {
    clearTimeout(this.retry);
    if (this.disposed) return;
    this.retry = setTimeout(() => void this.migrateAll().then(() => { if (!this.disposed) this.onChange(); }), 12_000);
    this.retry.unref();
  }

  private files(key: SessionKey): string {
    return [ENCRYPTED, ...PLAIN].map((name) => { const s = stat(join(this.dir(key), name)); return !s ? '-' : 'mtimeMs' in s ? [s.mtimeMs, s.ctimeMs, s.size, s.ino].join(':') : codeOf(s); }).join('|');
  }
  private async refresh(key: SessionKey) {
    const opened = await this.open(key);
    this.seen.set(this.dir(key), { files: this.files(key), view: opened.view });
    return opened;
  }
  /** 파일이 바뀐 세션만 다시 확인한다. 잠시 쓸 수 없던 것과 평문이 남은 것은 매번 다시 본다. */
  async check(keys: SessionKey[]): Promise<void> {
    await Promise.all(keys.map((key) => this.lock([key], async () => {
      const old = this.seen.get(this.dir(key));
      if (!old || old.view.status === 'unavailable' || (old.view.status === 'ready' && old.view.note) || old.files !== this.files(key)) await this.refresh(key);
    })));
  }
  /** check로 확인한 상태. 파일을 읽지 않는다. */
  view(key: SessionKey): SessionView { return this.seen.get(this.dir(key))?.view ?? { status: 'unavailable', at: null, note: UNCHECKED }; }

  /** 이전 버전이 남긴 평문을 모두 옮긴다. 하나가 실패해도 나머지는 계속하고, 실패는 그 세션의 상태로 남는다. */
  async migrateAll(): Promise<void> {
    await Promise.allSettled(this.stored().map((key) => this.lock([key], () => this.refresh(key))));
  }

  // ── 쓰는 쪽 ──
  /** 저장된 로그인 상태. 저장한 적이 없으면 null이고, 있는데 쓸 수 없으면 비로그인으로 넘어가지 않도록 이유를 던진다. */
  async load(key: SessionKey): Promise<StorageState | null> {
    const { view, state } = await this.lock([key], () => this.refresh(key));
    if (view.status === 'none') return null;
    if (!state) throw new Error(view.note ?? SESSION_DAMAGED);
    return state;
  }
  /** 실패하면 기존 세션은 그대로다. */
  save(key: SessionKey, state: StorageState): Promise<void> {
    return this.lock([key], async () => {
      const valid = parseStorageState(state);
      if (!valid) throw new Error('로그인 상태를 읽지 못해 저장하지 않았습니다. 기존 세션은 그대로입니다.');
      const dir = this.dir(key);
      await this.write(dir, valid, Date.now());
      // 사용자가 새로 로그인했으므로 손상된 것을 포함해 예전 평문은 모두 필요 없다.
      if (keySaved(this.dataDir)) for (const name of PLAIN) remove(join(dir, name));
      await this.refresh(key);
    });
  }
  /**
   * 세션을 잡은 채로 work를 부른다. work가 받는 remove와 removeSite는 남은 파일이 하나라도 있으면 던지므로, 그때는 DB도 바꾸지 않게 한다.
   * removeSite는 사이트의 폴더를 모르는 파일까지 모두 지운다. 그 사이트의 모든 세션을 잡았을 때만 부른다.
   */
  change<T>(keys: SessionKey[], work: (remove: (key: SessionKey) => void, removeSite: (siteId: number) => void) => T): Promise<T> {
    return this.lock(keys, () => work((key) => this.removeNow(key), (siteId) => this.removeSiteNow(siteId)));
  }
  private removeNow(key: SessionKey) {
    const dir = this.dir(key);
    this.seen.delete(dir);
    // 암호화 파일이 먼저 사라지면 못 지운 평문이 다음 실행에서 세션으로 되살아나므로 마지막에 지운다.
    const names = list(dir).sort((a, b) => Number(a === ENCRYPTED) - Number(b === ENCRYPTED));
    const failed = names.map((name) => remove(join(dir, name))).filter((e) => e !== null);
    const left = failed[0] ?? removeDir(dir);
    if (left) throw new Error(notRemoved(left));
    removeDir(this.siteDir(key.siteId));
  }
  private removeSiteNow(siteId: number) {
    for (const kind of ENV_KINDS) this.removeNow({ siteId, kind });
    const left = remove(this.siteDir(siteId));
    if (left) throw new Error(notRemoved(left));
  }
  /** 진행 중이던 옮기기는 끝까지 하되, 새 타이머를 만들거나 onChange를 부르지 않는다. */
  dispose() {
    this.disposed = true;
    clearTimeout(this.retry);
  }
}

/** 암호문이 어떤 키로 만들어졌는지를 나타내는 앞 세 글자 */
const tag = (data: Buffer) => data.subarray(0, 3).toString('latin1');
/** JSON.parse의 오류 문구에는 읽던 내용이 들어 있으므로 밖으로 던지지 않는다. */
function parse(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}
/** 없으면 null, 확인할 수 없으면 오류를 돌려준다. */
function stat(file: string): Stats | Error | null {
  try { return statSync(file); } catch (e) { return codeOf(e) === 'ENOENT' ? null : (e as Error); }
}
function list(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}
/** 지웠거나 원래 없으면 null, 아니면 오류 코드 */
function remove(path: string): string | null {
  try { rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); return null; } catch (e) { return codeOf(e); }
}
function removeDir(dir: string): string | null {
  try { rmdirSync(dir); return null; } catch (e) { return codeOf(e) === 'ENOENT' ? null : codeOf(e); }
}
/**
 * 암호화 키가 디스크에 저장됐는지. Windows에서는 키가 Local State에 있고, 새로 만든 키는 약 10초 뒤에 저장된다.
 * 그 전에 앱이 강제로 꺼지면 암호화한 세션을 열 수 없으므로, 저장되기 전에는 평문을 지우지 않는다.
 */
function keySaved(dataDir: string): boolean {
  if (process.platform !== 'win32') return true;
  try {
    const key = (parse(readFileSync(join(dataDir, 'Local State'), 'utf8')) as { os_crypt?: { encrypted_key?: unknown } } | undefined)?.os_crypt?.encrypted_key;
    return typeof key === 'string' && key.length > 0;
  } catch {
    return false;
  }
}
