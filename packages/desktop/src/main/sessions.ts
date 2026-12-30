import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseStorageState, type StorageState } from '@qa-pilot/core';
import type { SessionStatus } from '../shared/api';
import { canEncrypt, decrypt, encrypt } from './crypto';
import { codeOf, list, remove, removeDir, stat } from './files';
import { DEFAULT_PROFILE, isEnvKey, isLegacyEnv, isProfileKey } from './keys';

/** 로그인 상태 하나를 가리키는 이름. 프로필은 사이트가 함께 쓰고, 로그인 상태는 환경마다 따로다. */
export interface SessionKey { siteId: number; envKey: string; profileKey: string }
/** 화면에 보일 상태. 쿠키나 토큰은 들어 있지 않다. note는 문제가 있을 때의 안내다. */
export interface SessionView { status: SessionStatus; at: number | null; note: string | null; /** 보관 기한이 끝나는 시각. 기한이 없으면 없다. */ expiresAt?: number }
/** 보관 기한. days가 null이면 기한이 없다. since보다 먼저 로그인한 세션은 since부터 센다. */
export interface Retention { days: number | null; since: number }

export const SESSION_DAMAGED = '저장된 로그인 세션을 복호화할 수 없습니다. 세션을 삭제하거나 다시 로그인해 주세요.';
const KEEP = '저장된 세션은 지우지 않았습니다.';
export const SESSION_LOCKED = `OS의 암호화 저장소(키체인·키링)를 지금 사용할 수 없어 저장된 로그인 세션을 열지 못했습니다. ${KEEP} 잠금을 풀고 앱을 다시 시작해 주세요.`;
const NEWER = `더 새로운 버전의 앱에서 저장한 로그인 세션이라 열 수 없습니다. ${KEEP} 앱을 업데이트해 주세요.`;
const UNCHECKED = '로그인 세션을 아직 확인하지 못했습니다.';
const LEFTOVER = '암호화하지 않은 예전 세션 파일을 아직 지우지 못했습니다. 다음에 다시 지웁니다.';
const BROKEN_LEFTOVER = '읽을 수 없는 예전 세션 파일이 암호화되지 않은 채 남아 있습니다. 다시 로그인하거나 세션을 삭제하면 지워집니다.';
const CANNOT_ENCRYPT = '이 PC에서 암호화 저장을 사용할 수 없어 로그인 세션을 저장할 수 없습니다. OS의 키체인·키링을 켜고 앱을 다시 시작해 주세요.';
const unreadable = (e: unknown) => `로그인 세션 파일을 읽지 못했습니다(${codeOf(e)}). ${KEEP} 파일을 사용하는 다른 프로그램을 닫고 다시 시도해 주세요.`;
const notRemoved = (code: string) => `로그인 세션 파일을 모두 지우지 못했습니다(${code}). 일부는 이미 지웠습니다. 파일을 사용하는 다른 프로그램을 닫고 다시 시도해 주세요.`;

export const SESSION_EXPIRED = `로그인한 지 오래되어 보관 기한이 지났습니다. ${KEEP} 다시 로그인하거나 삭제해 주세요. 설정에서 기한을 늘리면 다시 쓸 수 있습니다.`;
const FUTURE = `저장한 시각이 이 PC의 시계보다 늦어 보관 기한을 확인할 수 없습니다. ${KEEP} PC의 날짜와 시간을 확인하거나 다시 로그인해 주세요.`;
const notMoved = (e: unknown) => `이전 버전의 로그인 세션을 새 위치로 옮기지 못했습니다(${codeOf(e)}). ${KEEP} 파일을 사용하는 다른 프로그램을 닫고 다시 시도해 주세요.`;
const DAY = 86_400_000;
/** 시계를 맞추면서 조금 뒤로 간 것은 미래로 보지 않는다. */
const CLOCK_SLACK = 3_600_000;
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
  private queue = new Map<number, Promise<unknown>>();
  /** 모든 세션을 지우는 일. 뒤에 온 작업은 이것이 끝나기를 기다린다. */
  private barrier: Promise<unknown> = Promise.resolve();
  /** 확인한 상태와 그때의 파일. 파일이 그대로면 다시 복호화하지 않는다. */
  private seen = new Map<string, { files: string; view: SessionView }>();
  private retry: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  /** @param onChange 기다리던 평문 삭제가 나중에 끝나 상태가 바뀌었을 때 부른다. */
  constructor(private dataDir: string, private onChange: () => void = () => {}, private retention: () => Retention = () => ({ days: null, since: 0 })) {}
  private get root() { return join(this.dataDir, 'sessions'); }

  // ── 이름과 경로 ──
  private path(siteId: number, envKey?: string, profileKey?: string): string {
    if (!Number.isSafeInteger(siteId) || siteId <= 0 || (envKey !== undefined && !isEnvKey(envKey)) || (profileKey !== undefined && !isProfileKey(profileKey))) throw new Error('잘못된 세션 이름입니다.');
    const dir = join(this.root, String(siteId), ...(envKey === undefined ? [] : [envKey]), ...(profileKey === undefined ? [] : [profileKey]));
    if (!dir.startsWith(this.root + sep)) throw new Error('잘못된 세션 이름입니다.');
    return dir;
  }
  private dir({ siteId, envKey, profileKey }: SessionKey): string { return this.path(siteId, envKey, profileKey); }
  /** 환경마다 세션이 하나이던 때의 폴더. 그 세션은 기본 프로필이 이어받는다. 해당하지 않으면 null이다. */
  private legacyDir({ siteId, envKey, profileKey }: SessionKey): string | null { return profileKey === DEFAULT_PROFILE && isLegacyEnv(envKey) ? this.path(siteId, envKey) : null; }
  private dirs(key: SessionKey): string[] { const legacy = this.legacyDir(key); return legacy ? [this.dir(key), legacy] : [this.dir(key)]; }
  /** 파일이 남아 있는 세션 전부. 등록되지 않은 사이트의 것도 평문으로 남기지 않으려고 폴더를 본다. */
  stored(siteId?: number): SessionKey[] {
    const sites = siteId === undefined ? list(this.root).filter((s) => /^[1-9]\d{0,14}$/.test(s)).map(Number) : [siteId];
    return sites.flatMap((id) => list(this.path(id)).filter(isEnvKey).flatMap((envKey) => {
      const names = list(this.path(id, envKey));
      const profiles = names.filter((p) => isProfileKey(p) && list(this.path(id, envKey, p)).length > 0);
      if (isLegacyEnv(envKey) && !profiles.includes(DEFAULT_PROFILE) && names.some((n) => [ENCRYPTED, ...PLAIN].includes(n))) profiles.push(DEFAULT_PROFILE);
      return profiles.map((profileKey) => ({ siteId: id, envKey, profileKey }));
    }));
  }
  /**
   * 이 환경에 세션이 있었는지. DB를 새 구조로 옮길 때 묻는다. 손상됐거나 지금 확인할 수 없는 것도 있는 것으로 본다.
   * 쓰다 만 임시 파일만 있는 것은 저장된 적이 없는 세션이라, 온전할 때만 센다.
   */
  existed(siteId: number, envKey: string): boolean {
    return this.dirs({ siteId, envKey, profileKey: DEFAULT_PROFILE }).some((dir) => stat(join(dir, ENCRYPTED)) !== null || this.plains([dir]).some((p) => p.status !== 'damaged' || !p.file.endsWith('.tmp')));
  }

  /** 한 사이트의 세션에 대한 작업은 차례로 한다. siteId가 null이면 모든 사이트의 작업이 끝나기를 기다리고, 그동안 다른 작업을 시작하지 않는다. */
  private lock<T>(siteId: number | null, work: () => T | Promise<T>): Promise<T> {
    const before = siteId === null ? [this.barrier, ...this.queue.values()] : [this.barrier, this.queue.get(siteId)];
    const run = Promise.all(before).then(work);
    const settled = run.then(() => {}, () => {});
    if (siteId === null) this.barrier = settled;
    else {
      this.queue.set(siteId, settled);
      void settled.then(() => { if (this.queue.get(siteId) === settled) this.queue.delete(siteId); });
    }
    return run;
  }

  // ── 암호화 ──
  /** 로그인 창을 열기 전에 부른다. 저장할 수 없으면 이유를 던진다. */
  async assertWritable(): Promise<void> {
    if (!(await canEncrypt())) throw new Error(CANNOT_ENCRYPT);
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
    if (!(await encrypt('확인'))) return { status: 'unavailable', note: SESSION_LOCKED };
    const opened = await decrypt(data);
    if ('problem' in opened) return opened.problem === 'locked' ? { status: 'unavailable', note: SESSION_LOCKED } : { status: 'damaged' };
    const state = parseStorageState(parse(opened.text));
    return state ? { status: 'ready', at: e.savedAt, state } : { status: 'damaged' };
  }

  /** 임시 파일을 복호화해 확인한 뒤에만 기존 파일과 바꾸고, 바꾼 파일도 다시 읽어 확인한다. 실패하면 기존 파일은 그대로다. */
  private async write(dir: string, state: StorageState, at: number): Promise<void> {
    const text = JSON.stringify(state);
    const data = await encrypt(text);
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
  /** 환경마다 세션이 하나이던 때의 파일을 새 폴더로 옮긴다. 내용은 보지 않으므로 열 수 없는 세션도 그대로 옮겨진다. 새 폴더에 같은 이름이 있으면 open이 가린다. 옮기지 못했으면 이유를 돌려준다. */
  private relocate(key: SessionKey): string | null {
    const from = this.legacyDir(key);
    if (!from) return null;
    const to = this.dir(key);
    remove(join(from, `${ENCRYPTED}.tmp`));
    for (const name of [ENCRYPTED, ...PLAIN]) {
      const old = stat(join(from, name));
      if (!old || stat(join(to, name))) continue;
      if (!('mtimeMs' in old)) return notMoved(old);
      try {
        mkdirSync(to, { recursive: true });
        renameSync(join(from, name), join(to, name));
      } catch (e) {
        return notMoved(e);
      }
    }
    return null;
  }
  private plains(dirs: string[]): Plain[] {
    return dirs.flatMap((dir) => PLAIN.map((name) => join(dir, name))).flatMap((file): Plain[] => {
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
    const stuck = this.relocate(key);
    if (stuck) return blocked('unavailable', stuck);
    let current = await this.read(join(dir, ENCRYPTED));
    if (current.status === 'unavailable') return blocked('unavailable', current.note);
    // 백업을 되살린 것처럼 양쪽에 모두 있으면 더 새로운 정상 세션을 쓴다.
    const legacy = this.legacyDir(key);
    const other: Stored = legacy && stat(join(legacy, ENCRYPTED)) ? await this.read(join(legacy, ENCRYPTED)) : { status: 'none' };
    if (other.status === 'unavailable' && current.status !== 'ready') return blocked('unavailable', other.note);
    if (other.status === 'ready' && (current.status !== 'ready' || other.at > current.at)) {
      try { renameSync(join(legacy!, ENCRYPTED), join(dir, ENCRYPTED)); } catch (e) { return blocked('unavailable', notMoved(e)); }
      current = other;
    }

    const savedAt = current.status === 'ready' ? current.at : -Infinity;
    // 쓰다 만 임시 파일은 저장된 적이 없는 세션이고 읽을 수도 없으므로 바로 지운다. 지우지 못하면 깨진 평문으로 다룬다.
    const plains = this.plains(this.dirs(key)).filter((p) => !(p.status === 'damaged' && p.file.endsWith('.tmp') && remove(p.file) === null));
    const newer = plains.filter((p) => p.at > savedAt).sort((a, b) => b.at - a.at);
    const locked = newer.find((p) => p.status === 'unavailable');
    if (locked?.status === 'unavailable') return blocked('unavailable', locked.note);
    const source = newer.find((p) => p.status === 'ready');
    if (source?.status === 'ready') {
      if (!(await encrypt('확인'))) return blocked('unavailable', SESSION_LOCKED);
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
    return this.dirs(key).flatMap((dir) => [ENCRYPTED, ...PLAIN].map((name) => { const s = stat(join(dir, name)); return !s ? '-' : 'mtimeMs' in s ? [s.mtimeMs, s.ctimeMs, s.size, s.ino].join(':') : codeOf(s); })).join('|');
  }
  private async refresh(key: SessionKey) {
    const opened = await this.open(key);
    this.seen.set(this.dir(key), { files: this.files(key), view: opened.view });
    return opened;
  }
  /** 파일이 바뀐 세션만 다시 확인한다. 잠시 쓸 수 없던 것과 평문이 남은 것은 매번 다시 본다. */
  async check(keys: SessionKey[]): Promise<void> {
    await Promise.all(keys.map((key) => this.lock(key.siteId, async () => {
      const old = this.seen.get(this.dir(key));
      if (!old || old.view.status === 'unavailable' || (old.view.status === 'ready' && old.view.note) || old.files !== this.files(key)) await this.refresh(key);
    })));
  }
  /** check로 확인한 상태에 지금 시각의 보관 기한을 더한 것. 파일을 읽지 않는다. */
  view(key: SessionKey): SessionView { return this.retain(this.seen.get(this.dir(key))?.view ?? { status: 'unavailable', at: null, note: UNCHECKED }); }
  /** 기한이 지난 세션은 지우지 않고 막기만 한다. 시계가 틀렸거나 기한을 잘못 줄였을 때 되돌릴 수 있어야 한다. */
  private retain(view: SessionView): SessionView {
    if (view.status !== 'ready' || view.at === null) return view;
    const { days, since } = this.retention();
    if (days === null) return view;
    const now = Date.now();
    // 기준 시각이 미래면 옮길 때의 시계가 틀렸던 것이므로 쓰지 않는다.
    const expiresAt = Math.max(view.at, since <= now ? since : 0) + days * DAY;
    if (view.at > now + CLOCK_SLACK) return { ...view, status: 'expired', note: FUTURE };
    return now >= expiresAt ? { ...view, status: 'expired', note: SESSION_EXPIRED, expiresAt } : { ...view, expiresAt };
  }

  /** 이전 버전이 남긴 평문을 모두 옮긴다. 하나가 실패해도 나머지는 계속하고, 실패는 그 세션의 상태로 남는다. */
  async migrateAll(): Promise<void> {
    await Promise.allSettled(this.stored().map((key) => this.lock(key.siteId, () => this.refresh(key))));
  }

  // ── 쓰는 쪽 ──
  /** 저장된 로그인 상태. 저장한 적이 없으면 null이고, 있는데 쓸 수 없으면 비로그인으로 넘어가지 않도록 이유를 던진다. */
  async load(key: SessionKey): Promise<StorageState | null> {
    const opened = await this.lock(key.siteId, () => this.refresh(key));
    const { state } = opened;
    const view = this.retain(opened.view);
    if (view.status === 'none') return null;
    if (!state || view.status === 'expired') throw new Error(view.note ?? SESSION_DAMAGED);
    return state;
  }
  /** 실패하면 기존 세션은 그대로다. */
  save(key: SessionKey, state: StorageState): Promise<void> {
    return this.lock(key.siteId, async () => {
      const valid = parseStorageState(state);
      if (!valid) throw new Error('로그인 상태를 읽지 못해 저장하지 않았습니다. 기존 세션은 그대로입니다.');
      const dir = this.dir(key);
      await this.write(dir, valid, Date.now());
      // 사용자가 새로 로그인했으므로 손상된 것을 포함해 예전 평문은 모두 필요 없다.
      if (keySaved(this.dataDir)) for (const d of this.dirs(key)) for (const name of PLAIN) remove(join(d, name));
      const legacy = this.legacyDir(key);
      if (legacy) remove(join(legacy, ENCRYPTED));
      await this.refresh(key);
    });
  }
  /** 한 사이트의 세션을 잡은 채로 work를 부른다. work가 받는 remove는 남은 파일이 하나라도 있으면 던지므로, 그때는 DB도 바꾸지 않게 한다. */
  change<T>(siteId: number, work: (remove: SessionRemover) => T): Promise<T> {
    return this.lock(siteId, () => work({
      profile: (envKey, profileKey) => this.removeProfile({ siteId, envKey, profileKey }), env: (envKey) => this.purge(this.path(siteId, envKey)), site: () => this.purge(this.path(siteId)),
    }));
  }
  /** 등록되지 않은 사이트의 것과 평문, 임시 파일까지 모두 지운다. 못 지운 것이 있어도 나머지는 지우고, 끝에 알린다. */
  removeAll(before: () => void): Promise<void> {
    return this.lock(null, () => { before(); this.purge(this.root); });
  }
  private removeProfile(key: SessionKey) {
    const legacy = this.legacyDir(key);
    // 암호화 파일이 먼저 사라지면 못 지운 평문이 다음 실행에서 세션으로 되살아나므로 마지막에 지운다.
    const old = legacy ? [...PLAIN, `${ENCRYPTED}.tmp`, ENCRYPTED].map((name) => remove(join(legacy, name))) : [];
    this.purge(this.dir(key), old.find((e) => e !== null) ?? null);
    removeDir(this.path(key.siteId, key.envKey));
    removeDir(this.path(key.siteId));
  }
  private purge(dir: string, failed: string | null = null) {
    for (const known of this.seen.keys()) if (known === dir || known.startsWith(dir + sep)) this.seen.delete(known);
    const errors = walk(dir).sort((a, b) => Number(a.endsWith(ENCRYPTED)) - Number(b.endsWith(ENCRYPTED))).map(remove);
    const left = errors.find((e) => e !== null) ?? remove(dir) ?? failed;
    if (left) throw new Error(notRemoved(left));
  }
  /** 진행 중이던 옮기기는 끝까지 하되, 새 타이머를 만들거나 onChange를 부르지 않는다. */
  dispose() {
    this.disposed = true;
    clearTimeout(this.retry);
  }
}

export interface SessionRemover { profile(envKey: string, profileKey: string): void; env(envKey: string): void; /** 모르는 파일까지 모두 지운다. */ site(): void }

/** 폴더 안의 파일 전부. 링크는 따라가지 않는다. */
function walk(dir: string): string[] {
  try { return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)])); } catch { return []; }
}
/** JSON.parse의 오류 문구에는 읽던 내용이 들어 있으므로 밖으로 던지지 않는다. */
function parse(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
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
