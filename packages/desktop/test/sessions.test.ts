import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { crawlSite, openLoginSession, runCase, specHash, type CachedStep, type CaseRunResult, type LoginStorage, type StorageState } from '@qa-pilot/core';
import { Service } from '../src/main/service';
import { SESSION_DAMAGED, SESSION_LOCKED, SessionStore, type SessionKey } from '../src/main/sessions';

/** 키를 바꿀 수 있는 가짜 OS 암호화. 실제와 같이 앞 세 글자가 키의 종류다. */
const os = vi.hoisted(() => ({ available: true, tag: 'v10', key: Buffer.alloc(32, 1), locked: false, backend: 'gnome_libsecret', decrypts: 0 }));
vi.mock('electron', () => ({
  safeStorage: {
    isAsyncEncryptionAvailable: async () => os.available,
    getSelectedStorageBackend: () => os.backend,
    encryptStringAsync: async (s: string) => {
      if (os.locked) throw new Error('Error while encrypting the text provided to safeStorage.encryptStringAsync.');
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', os.key, iv);
      const body = Buffer.concat([c.update(s, 'utf8'), c.final()]);
      return Buffer.concat([Buffer.from(os.tag), iv, c.getAuthTag(), body]);
    },
    decryptStringAsync: async (b: Buffer) => {
      if (os.locked) throw new Error('safeStorage.decryptStringAsync is temporarily unavailable. Please try again.');
      try {
        if (b.subarray(0, 3).toString() !== os.tag) throw new Error();
        const d = createDecipheriv('aes-256-gcm', os.key, b.subarray(3, 15));
        d.setAuthTag(b.subarray(15, 31));
        const result = Buffer.concat([d.update(b.subarray(31)), d.final()]).toString('utf8');
        if (result !== '확인') os.decrypts++;
        return { result };
      } catch {
        throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.');
      }
    },
  },
}));
/** 파일 작업을 원하는 곳에서 실패시킨다. */
const disk = vi.hoisted(() => ({ fail: null as null | ((op: string, path: string) => string | false | undefined | null), ops: [] as string[] }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const wrap = <F extends (...a: never[]) => unknown>(op: string, f: F, at = 0) => ((...a: Parameters<F>) => {
    const path = String(a[at]);
    const code = disk.fail?.(op, path);
    if (code) throw Object.assign(new Error(`${code}: ${path}`), { code });
    disk.ops.push(`${op} ${path.split(/[\\/]/).pop()}`);
    return f(...a);
  }) as unknown as F;
  return { ...fs, openSync: wrap('open', fs.openSync), renameSync: wrap('rename', fs.renameSync as never, 1), rmSync: wrap('rm', fs.rmSync), readFileSync: wrap('read', fs.readFileSync as never), statSync: wrap('stat', fs.statSync as never) };
});
vi.mock('@qa-pilot/core', async (original) => ({
  ...(await original<typeof import('@qa-pilot/core')>()),
  launchBrowser: vi.fn(async () => ({ close: async () => {} })), runCase: vi.fn(), crawlSite: vi.fn(), openLoginSession: vi.fn(), disposeLocalCli: vi.fn(async () => {}),
}));

const SECRET = 'Zx9-cookie-secret';
const TOKEN = '한글 token-88f1 "따옴표"';
const make = (value = SECRET): StorageState => ({
  cookies: [{ name: 'sid_fake', value, domain: 'a.example', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }],
  origins: [{ origin: 'https://a.example', localStorage: [{ name: 'tok_fake', value: TOKEN }] }],
});
const EMPTY: StorageState = { cookies: [], origins: [] };
const key: SessionKey = { siteId: 1, envKey: 'local', profileKey: 'default' };
const of = (siteId: number, envKey: string): SessionKey => ({ siteId, envKey, profileKey: 'default' });
const OLD = new Date('2026-01-02T03:04:05.678Z');

let dir: string;
let sessions: SessionStore;
/** 환경마다 세션이 하나이던 B-6의 폴더에 파일을 만들지 */
let b6 = false;
const at = (name: string, k = key) => join(dir, 'sessions', String(k.siteId), k.envKey, k.profileKey, name);
const oldAt = (name: string, k = key) => join(dir, 'sessions', String(k.siteId), k.envKey, name);
const ENC = 'storageState.enc';
const PLAIN = 'storageState.json';
const put = (name: string, content: unknown, when = OLD, k = key) => {
  const file = (b6 ? oldAt : at)(name, k);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  utimesSync(file, when, when);
};
/** 이 세션의 파일. 어느 폴더에 있든 모은다. */
const names = (k = key) => [oldAt('x', k), at('x', k)].flatMap((f) => (existsSync(dirname(f)) ? readdirSync(dirname(f)) : [])).filter((n) => n !== k.profileKey).sort();
const reopen = () => { sessions.dispose(); sessions = new SessionStore(dir); return sessions; };
const status = async (k = key) => { await sessions.check([k]); return sessions.view(k).status; };
/** 어떤 표기로든 비밀 값이 들어 있는 파일 */
const leaks = (...values: string[]) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).filter((f) => {
  const b = readFileSync(join(f.parentPath, f.name));
  return values.some((v) => [Buffer.from(v), Buffer.from(v, 'utf16le'), ...[0, 1, 2].map((n) => Buffer.from(Buffer.concat([Buffer.alloc(n), Buffer.from(v)]).toString('base64').slice(n ? 4 : 0, -4)))].some((x) => b.includes(x)));
}).map((f) => f.name);
const VALUES = [SECRET, TOKEN, 'sid_fake', 'tok_fake', 'a.example'];
const tamper = () => { const e = JSON.parse(readFileSync(at(ENC), 'utf8')); const b = Buffer.from(e.data, 'base64'); b[40]! ^= 1; writeFileSync(at(ENC), JSON.stringify({ ...e, data: b.toString('base64') })); };
const platform = (value: string) => vi.spyOn(process, 'platform', 'get').mockReturnValue(value as never);

beforeEach(() => {
  Object.assign(os, { available: true, tag: 'v10', key: Buffer.alloc(32, 1), locked: false, backend: 'gnome_libsecret', decrypts: 0 });
  disk.fail = null;
  b6 = false;
  dir = mkdtempSync(join(tmpdir(), 'qa-pilot-sessions-'));
  writeFileSync(join(dir, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: 'x' } }));
  sessions = new SessionStore(dir);
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); disk.fail = null; sessions.dispose(); rmSync(dir, { recursive: true, force: true }); });

describe('암호화 저장', () => {
  it('다시 켜도 그대로 읽고, 디스크에는 이름과 값이 어떤 표기로도 없다', async () => {
    put('sanity', make());
    expect(leaks(SECRET)).toEqual(['sanity']);
    rmSync(at('sanity'));
    const before = Date.now();
    await sessions.save(key, make());
    expect(await reopen().load(key)).toEqual(make());
    expect(sessions.view(key)).toEqual({ status: 'ready', at: expect.any(Number), note: null });
    expect(sessions.view(key).at).toBeGreaterThanOrEqual(before);
    expect(names()).toEqual([ENC]);
    expect(leaks(...VALUES)).toEqual([]);
  });
  it('쿠키가 없는 정상 세션도 저장하고 읽는다. 저장한 적이 없으면 null이다', async () => {
    expect(await sessions.load(key)).toBeNull();
    expect(await status()).toBe('none');
    await sessions.save(key, EMPTY);
    expect(await sessions.load(key)).toEqual(EMPTY);
    expect(await status()).toBe('ready');
  });
  it.each([
    ['사용할 수 없다고 답함', () => { os.available = false; }], ['암호화가 실패함', () => { os.locked = true; }],
    ['Linux에 키링이 없음', () => { platform('linux'); os.backend = 'basic_text'; }], ['Linux의 저장소를 알 수 없음', () => { platform('linux'); os.backend = 'unknown'; }],
    ['키링은 있다는데 고정 키(v10)로 암호화함', () => { platform('linux'); }],
  ])('%s: 평문으로 저장하지 않고 거부한다', async (_name, broken) => {
    broken();
    await expect(sessions.assertWritable()).rejects.toThrow(/암호화 저장을 사용할 수 없어/);
    await expect(sessions.save(key, make())).rejects.toThrow(/암호화 저장을 사용할 수 없어/);
    expect(names()).toEqual([]);
    expect(leaks(...VALUES)).toEqual([]);
  });
  it('Linux에서도 키링의 키를 쓰면 저장한다', async () => {
    platform('linux');
    os.tag = 'v11';
    await sessions.assertWritable();
    await sessions.save(key, make());
    expect(await sessions.load(key)).toEqual(make());
  });
  it.each(['open', 'rename'])('%s에서 실패하면 기존 세션이 그대로이고, 오류에 경로가 없다', async (op) => {
    await sessions.save(key, make('old'));
    disk.fail = (o, p) => o === op && p.includes(ENC) && 'EPERM';
    const e = await sessions.save(key, make('new')).then(() => null, (x: Error) => x);
    expect(e!.message).toMatch(/저장하지 못했습니다\(EPERM\)/);
    expect(e!.message).not.toContain('sessions');
    disk.fail = null;
    expect(await reopen().load(key)).toEqual(make('old'));
    expect(names()).toEqual([ENC]);
  });
  it('형식이 틀린 상태는 저장하지 않고 기존 세션을 둔다', async () => {
    await sessions.save(key, make());
    await expect(sessions.save(key, {} as StorageState)).rejects.toThrow(/기존 세션은 그대로/);
    expect(await sessions.load(key)).toEqual(make());
  });
  it('세션 폴더 밖을 가리키는 이름은 거절한다', async () => {
    for (const bad of [
      { siteId: 0 }, { siteId: 1.5 }, { siteId: '../..' }, { envKey: '..' }, { envKey: '../../x' }, { envKey: 'toString' }, { envKey: 'E12345678901a' }, { envKey: 'con' }, { envKey: '운영' },
      { profileKey: '..' }, { profileKey: '../default' }, { profileKey: 'none' }, { profileKey: 'missing' }, { profileKey: 'nul' }, { profileKey: 'P12345678901a' }, { profileKey: '관리자' },
    ].map((x) => ({ ...key, ...x })) as unknown as SessionKey[]) {
      await expect(async () => sessions.load(bad)).rejects.toThrow('잘못된 세션 이름');
      await expect(async () => sessions.save(bad, make())).rejects.toThrow('잘못된 세션 이름');
      await expect(async () => sessions.change(1, (remove) => remove.profile(bad.envKey, bad.siteId === 1 ? bad.profileKey : '..'))).rejects.toThrow('잘못된 세션 이름');
    }
    expect(existsSync(join(dir, 'sessions'))).toBe(false);
  });
});

describe('손상과 잠시 쓸 수 없음', () => {
  const content = async (text: string, o: object = {}) => { const { safeStorage } = await import('electron'); put(ENC, { version: 1, cipher: 'safeStorage', savedAt: 5, data: (await safeStorage.encryptStringAsync(text)).toString('base64'), ...o }); };
  it.each<[string, () => unknown]>([
    ['암호문이 바뀜', tamper], ['다른 PC의 키', () => { os.key = Buffer.alloc(32, 2); }], ['파일이 비어 있음', () => put(ENC, '')], ['JSON이 깨짐', () => put(ENC, '{"version":1')],
    ['평문이 들어 있음', () => put(ENC, make())], ['암호문이 비어 있음', () => put(ENC, { version: 1, cipher: 'safeStorage', savedAt: 1, data: '' })], ['저장 시각이 없음', () => content('{}', { savedAt: null })],
    ['복호화한 내용이 JSON이 아님', () => content('x')], ['복호화한 내용이 빈 객체', () => content('{}')], ['cookies가 배열이 아님', () => content('{"cookies":{},"origins":[]}')],
  ])('%s: 손상으로 알리고 실행을 막으며, 파일은 지우지 않는다', async (_name, broken) => {
    await sessions.save(key, make());
    await broken();
    const before = readFileSync(at(ENC));
    reopen();
    await expect(sessions.load(key)).rejects.toThrow(SESSION_DAMAGED);
    expect(await status()).toBe('damaged');
    await sessions.migrateAll();
    expect(readFileSync(at(ENC))).toEqual(before);
    await sessions.save(key, make('new'));
    expect(await sessions.load(key)).toEqual(make('new'));
  });
  it.each<[string, () => void, () => void]>([
    ['키체인이 잠김', () => { os.locked = true; }, () => { os.locked = false; }],
    ['암호화를 쓸 수 없음', () => { os.available = false; }, () => { os.available = true; }],
    ['키링을 못 찾아 다른 키를 씀', () => { os.tag = 'v11'; }, () => { os.tag = 'v10'; }],
    ['파일을 읽을 수 없음(EBUSY)', () => { disk.fail = (o, p) => o === 'read' && p.endsWith(ENC) && 'EBUSY'; }, () => { disk.fail = null; }],
    ['파일을 읽을 수 없음(EACCES)', () => { disk.fail = (o, p) => o !== 'rm' && p.endsWith(ENC) && 'EACCES'; }, () => { disk.fail = null; }],
  ])('%s: 손상이나 세션 없음으로 보지 않고, 풀리면 그대로 쓴다', async (_name, broken, fix) => {
    await sessions.save(key, make());
    reopen();
    broken();
    const e = await sessions.load(key).then(() => null, (x: Error) => x);
    expect(e!.message).toMatch(/지우지 않았습니다/);
    expect(e!.message).not.toMatch(/삭제|qa-pilot-sessions/);
    expect(await status()).toBe('unavailable');
    fix();
    expect(await status()).toBe('ready');
    expect(await sessions.load(key)).toEqual(make());
  });
  it('더 새로운 버전의 파일은 손상이 아니다', async () => {
    put(ENC, { version: 2, x: 1 });
    await expect(sessions.load(key)).rejects.toThrow(/업데이트/);
    expect(await status()).toBe('unavailable');
  });
  it('파일이 그대로면 다시 복호화하지 않고, 바뀌면 바로 알아챈다', async () => {
    await sessions.save(key, make());
    os.decrypts = 0;
    for (let i = 0; i < 5; i++) expect(await status()).toBe('ready');
    expect(os.decrypts).toBe(0);
    const good = readFileSync(at(ENC));
    tamper();
    expect(await status()).toBe('damaged');
    writeFileSync(at(ENC), good);
    expect(await status()).toBe('ready');
    rmSync(at(ENC));
    expect(await status()).toBe('none');
  });
});

describe.each([['B-6의 폴더', true], ['새 폴더', false]])('평문 세션 옮기기: %s', (_layout, old) => {
  beforeEach(() => { b6 = old; });
  it('암호화하고, 확인한 뒤 평문을 지우며, 로그인한 시각을 유지한다', async () => {
    put(PLAIN, make());
    disk.ops.length = 0;
    await sessions.migrateAll();
    const steps = disk.ops.slice(old ? disk.ops.indexOf(`rename ${PLAIN}`) + 1 : 0).filter((o) => /^(open|rename) |^read storageState\.enc|^rm storageState\.json$/.test(o));
    expect(steps).toEqual([`read ${ENC}`, `open ${ENC}.tmp`, `read ${ENC}.tmp`, `rename ${ENC}`, `read ${ENC}`, `rm ${PLAIN}`]);
    expect(names()).toEqual([ENC]);
    expect(leaks(...VALUES)).toEqual([]);
    expect(await reopen().load(key)).toEqual(make());
    expect(sessions.view(key).at).toBe(OLD.getTime());
  });
  it('기동할 때 옮기지 못했어도 처음 읽거나 확인할 때 옮긴다', async () => {
    put(PLAIN, make());
    expect(await sessions.load(key)).toEqual(make());
    put(PLAIN, make(), OLD, of(2, 'prod'));
    expect(await status(of(2, 'prod'))).toBe('ready');
    expect(leaks(...VALUES)).toEqual([]);
  });
  it.each<[string, (op: string, path: string) => boolean, string[]]>([
    ['임시 파일 쓰기', (o) => o === 'open', [PLAIN]],
    ['임시 파일 확인', (o, p) => o === 'read' && p.endsWith(`${ENC}.tmp`), [PLAIN]],
    ['이름 바꾸기', (o) => o === 'rename', [PLAIN]],
    ['평문 삭제', (o, p) => o === 'rm' && p.endsWith(PLAIN), [ENC, PLAIN]],
  ])('%s에서 실패하면 평문을 지우지 않고, 다음 기동이 끝낸다', async (_name, fail, left) => {
    put(PLAIN, make());
    disk.fail = (o, p) => fail(o, p) && 'EPERM';
    await sessions.migrateAll();
    expect(names()).toEqual(left);
    expect(sessions.view(key)).toMatchObject(left.length > 1 ? { status: 'ready', note: expect.stringMatching(/아직 지우지 못했습니다/) } : { status: 'unavailable', note: expect.stringMatching(/옮기지 못했습니다/) });
    disk.fail = null;
    await reopen().migrateAll();
    expect(names()).toEqual([ENC]);
    expect(await sessions.load(key)).toEqual(make());
    expect(sessions.view(key)).toEqual({ status: 'ready', at: OLD.getTime(), note: null });
  });
  it('평문만 지우지 못했으면 재기동하지 않아도 다음 접근에서 지운다', async () => {
    put(PLAIN, make());
    disk.fail = (o, p) => o === 'rm' && p.endsWith(PLAIN) && 'EBUSY';
    expect(await status()).toBe('ready');
    disk.fail = null;
    await status();
    expect(names()).toEqual([ENC]);
    expect(sessions.view(key).note).toBeNull();
  });
  it.runIf(process.platform === 'win32')('새 암호화 키가 디스크에 저장되기 전에는 평문을 지우지 않고, 저장된 뒤 스스로 지운다', async () => {
    vi.useFakeTimers();
    const changed = vi.fn();
    sessions = new SessionStore(dir, changed);
    rmSync(join(dir, 'Local State'));
    put(PLAIN, make());
    await sessions.migrateAll();
    expect(names()).toEqual([ENC, PLAIN]);
    writeFileSync(join(dir, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: 'x' } }));
    await vi.advanceTimersByTimeAsync(12_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    expect(names()).toEqual([ENC]);
  });
  it.runIf(process.platform === 'win32').each([['빈 문자열', ''], ['문자열이 아님', 1], ['없음', undefined]])('Local State의 암호화 키가 %s이면 저장되지 않은 것으로 보고 평문을 남긴다', async (_name, encrypted_key) => {
    writeFileSync(join(dir, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key } }));
    put(PLAIN, make());
    await sessions.migrateAll();
    expect(names()).toEqual([ENC, PLAIN]);
  });
  it.runIf(process.platform === 'win32')('옮기는 도중에 dispose하면 새 타이머를 만들지 않는다', async () => {
    vi.useFakeTimers();
    const changed = vi.fn();
    sessions = new SessionStore(dir, changed);
    rmSync(join(dir, 'Local State'));
    put(PLAIN, make());
    const moving = sessions.migrateAll();
    sessions.dispose();
    await moving;
    expect(names()).toEqual([ENC, PLAIN]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(changed).not.toHaveBeenCalled();
  });
  it.runIf(process.platform === 'win32')('타이머가 부른 옮기기 도중에 dispose하면 onChange를 부르지 않는다', async () => {
    vi.useFakeTimers();
    const changed = vi.fn();
    sessions = new SessionStore(dir, changed);
    rmSync(join(dir, 'Local State'));
    put(PLAIN, make());
    await sessions.migrateAll();
    const again = vi.spyOn(sessions, 'migrateAll');
    vi.advanceTimersByTime(12_000);
    expect(again).toHaveBeenCalledOnce();
    sessions.dispose();
    await again.mock.results[0]!.value;
    await vi.advanceTimersByTimeAsync(0);
    expect(changed).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('이전 버전으로 돌아가 다시 로그인한 더 새로운 평문을 쓰고, 더 오래된 평문은 버린다', async () => {
    await sessions.save(key, make('enc'));
    const later = new Date(Date.now() + 60_000);
    put(PLAIN, make('newer'), later);
    expect(await reopen().load(key)).toEqual(make('newer'));
    expect(sessions.view(key).at).toBe(later.getTime());
    put(PLAIN, make('older'), OLD);
    expect(await sessions.load(key)).toEqual(make('newer'));
    expect(names()).toEqual([ENC]);
  });
  it('암호화 파일이 손상됐으면 더 오래된 평문이라도 되살린다', async () => {
    await sessions.save(key, make('enc'));
    tamper();
    put(PLAIN, make('plain'));
    expect(await reopen().load(key)).toEqual(make('plain'));
    expect(names()).toEqual([ENC]);
  });
  it('읽을 수 없는 새 평문이 있으면 정상인 암호화 세션을 쓰고, 남아 있다고 알린다', async () => {
    await sessions.save(key, make('enc'));
    put(PLAIN, '{"cookies":[', new Date(Date.now() + 60_000));
    expect(await sessions.load(key)).toEqual(make('enc'));
    expect(sessions.view(key).note).toMatch(/읽을 수 없는 예전 세션 파일/);
    expect(names()).toEqual([ENC, PLAIN]);
    await sessions.save(key, make('again'));
    expect(names()).toEqual([ENC]);
  });
  it('더 새로운 평문을 잠시 읽을 수 없으면 옛 세션으로 실행하지 않고 막는다', async () => {
    await sessions.save(key, make('enc'));
    put(PLAIN, make('newer'), new Date(Date.now() + 60_000));
    disk.fail = (o, p) => o === 'read' && p.endsWith(PLAIN) && 'EBUSY';
    await expect(sessions.load(key)).rejects.toThrow(/EBUSY/);
    disk.fail = null;
    expect(await sessions.load(key)).toEqual(make('newer'));
  });
  it.each([['깨진 JSON', `{"cookies":[{"name":"sid_fake","value":"${SECRET}"`], ['빈 객체', '{}'], ['빈 파일', '']])('%s인 평문은 지우지 않고 손상으로 알리며, 오류에 내용이 없다', async (_name, text) => {
    put(PLAIN, text);
    await sessions.migrateAll();
    expect(names()).toEqual([PLAIN]);
    expect(await status()).toBe('damaged');
    const e = await sessions.load(key).then(() => null, (x: Error) => x);
    expect(e!.message).toBe(SESSION_DAMAGED);
    await sessions.change(1, (remove) => remove.profile('local', 'default'));
    expect(names()).toEqual([]);
    expect(await status()).toBe('none');
  });
  it('암호화를 쓸 수 없으면 평문을 그대로 두고 막으며, 쓸 수 있게 되면 옮긴다', async () => {
    put(PLAIN, make());
    os.available = false;
    await sessions.migrateAll();
    await expect(sessions.load(key)).rejects.toThrow(SESSION_LOCKED);
    expect(names()).toEqual([PLAIN]);
    expect(readFileSync(at(PLAIN), 'utf8')).toBe(JSON.stringify(make()));
    os.available = true;
    expect(await status()).toBe('ready');
    expect(names()).toEqual([ENC]);
  });
  it('쓰다 만 임시 파일: 온전하면 살리고, 깨졌으면 지운다. 암호화 임시 파일도 지운다', async () => {
    put(`${PLAIN}.tmp`, make('tmp'));
    put(`${ENC}.tmp`, 'x');
    expect(await sessions.load(key)).toEqual(make('tmp'));
    expect(names()).toEqual([ENC]);
    const other: SessionKey = of(1, 'prod');
    put(`${PLAIN}.tmp`, '{"cook', OLD, other);
    expect(await status(other)).toBe('none');
    expect(names(other)).toEqual([]);
  });
  it.each([['더 새로움', 60_000], ['더 오래됨', -60_000]])('지우지 못한 깨진 임시 파일(%s)이 정상인 암호화 세션을 막지 않고, 남아 있다고 알린다', async (_name, ms) => {
    await sessions.save(key, make());
    put(`${PLAIN}.tmp`, '{"cook', new Date(Date.now() + ms));
    disk.fail = (o, p) => o === 'rm' && p.endsWith(`${PLAIN}.tmp`) && 'EBUSY';
    expect(await sessions.load(key)).toEqual(make());
    expect(sessions.view(key)).toMatchObject({ status: 'ready', note: expect.stringMatching(/예전 세션 파일/) });
    disk.fail = null;
    expect(await status()).toBe('ready');
    expect(sessions.view(key).note).toBeNull();
    expect(names()).toEqual([ENC]);
  });
  it('깨진 임시 파일만 있고 지우지 못하면 세션이 없다고 하지 않는다. 지울 수 있게 되면 다음에 읽을 때 풀린다', async () => {
    put(`${PLAIN}.tmp`, '{"cook');
    disk.fail = (o, p) => o === 'rm' && p.endsWith(`${PLAIN}.tmp`) && 'EBUSY';
    await expect(sessions.load(key)).rejects.toThrow(SESSION_DAMAGED);
    expect(await status()).toBe('damaged');
    disk.fail = null;
    expect(await sessions.load(key)).toBeNull();
    expect(names()).toEqual([]);
  });
  it('하나가 실패해도 나머지 세션을 옮기고, 등록되지 않은 사이트의 것도 옮긴다', async () => {
    const all = [key, of(2, 'prod'), of(77, 'staging')];
    for (const k of all) put(PLAIN, make(), OLD, k);
    mkdirSync(join(dir, 'sessions', '남의 폴더', 'local'), { recursive: true });
    disk.fail = (o, p) => o === 'open' && p.includes(join('sessions', '1')) && 'ENOSPC';
    await sessions.migrateAll();
    expect(all.map((k) => names(k))).toEqual([[PLAIN], [ENC], [ENC]]);
  });
});

describe('삭제', () => {
  it('암호화 파일, 평문, 임시 파일을 모두 지운다', async () => {
    for (const n of [ENC, `${ENC}.tmp`, PLAIN, `${PLAIN}.tmp`]) put(n, 'x');
    await sessions.change(1, (remove) => remove.profile('local', 'default'));
    expect(readdirSync(join(dir, 'sessions'))).toEqual([]);
    await sessions.change(1, (remove) => remove.profile('local', 'default'));
  });
  it('평문을 지우지 못하면 알리고, 다시 삭제할 수 있다', async () => {
    await sessions.save(key, make());
    put(PLAIN, make());
    disk.fail = (o, p) => o === 'rm' && p.endsWith(PLAIN) && 'EBUSY';
    await expect(sessions.change(1, (remove) => remove.profile('local', 'default'))).rejects.toThrow(/모두 지우지 못했습니다\(EBUSY\)/);
    expect(names()).toContain(PLAIN);
    disk.fail = null;
    await sessions.change(1, (remove) => remove.profile('local', 'default'));
    expect(names()).toEqual([]);
  });
  it('저장과 삭제를 동시에 불러도 차례로 한다', async () => {
    const saving = sessions.save(key, make());
    const deleting = sessions.change(1, (remove) => remove.profile('local', 'default'));
    await Promise.all([saving, deleting]);
    expect(names()).toEqual([]);
    expect(await sessions.load(key)).toBeNull();
  });
});

describe('Service', () => {
  let service: Service;
  let events: [string, unknown][];
  const result: CaseRunResult = { status: 'passed', summary: '', steps: [], diagnostics: [], durationMs: 1, usage: { inputTokens: 0, outputTokens: 0, llmCalls: 0 }, executionMode: 'cached' };
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(runCase).mockResolvedValue(result);
    events = [];
    service = new Service(dir, '0', (name, payload) => { events.push([name, payload]); }, 'github-light');
  });
  afterEach(() => service.dispose());
  /** 캐시가 있는 케이스 하나를 가진 사이트 */
  const envOf = (kind: string, name: string) => ({ name: kind, url: `http://${kind}.${name}.test/`, production: kind === 'prod' });
  /** 모든 환경에서 '기본 세션'을 고른 사이트. guest에 적은 환경은 비로그인 그대로다. */
  const site = (name: string, kinds = ['local'], guest: string[] = []) => {
    const { siteId } = service.createSite(name, kinds.map((kind) => envOf(kind, name)));
    const profileKey = service.saveProfile(siteId, null, '기본 세션', '', null).key;
    for (const e of service.store.listEnvs(siteId)) if (!guest.includes(e.name)) service.selectSession(e.id, profileKey);
    service.store.addCase(siteId, null, '확인');
    const c = service.store.casesForRun(siteId, null)[0]!;
    service.store.saveCache(c.id, 'pc', { version: 1, specHash: specHash(c), steps: [{ action: 'goto', intent: '진입', relativePath: '/' }, { action: 'assert_text_visible', intent: '확인', value: 'x' }] as CachedStep[] });
    const envs = service.store.listEnvs(siteId);
    const env = (kind: string) => envs.find((e) => e.name === kind)!;
    return {
      siteId, envs, profileKey, env, key: (kind = 'local'): SessionKey => ({ siteId, envKey: env(kind).env_key, profileKey }), guest: (kind = 'local') => service.selectSession(env(kind).id, 'none'),
      login: (kind = 'local') => service.startLogin(env(kind).id, profileKey), clear: (kind = 'local') => service.clearSession(env(kind).id, profileKey),
      run: (kind = 'local') => service.startRun(siteId, env(kind).id, [c.id], ['pc'], false, false),
    };
  };
  const finished = (runId: number) => vi.waitFor(() => { expect(service.store.getRun(runId).status).toBe('done'); expect(service.getState().run).toBeNull(); });
  const used = () => vi.mocked(runCase).mock.calls.map(([o]) => o.storageState);
  /** 로그인 창 대신 저장 함수를 꺼내 쓴다. */
  const login = () => {
    let storage!: LoginStorage;
    let done!: (v: { saved: boolean }) => void;
    vi.mocked(openLoginSession).mockImplementationOnce(async (_url, s) => { storage = s as LoginStorage; return { save: async () => {}, cancel: async () => done({ saved: false }), done: new Promise((r) => { done = r; }) }; });
    return { storage: () => storage, close: (saved = true) => done({ saved }) };
  };

  it('저장한 세션으로 실행하고, 비로그인을 고른 환경은 비로그인으로 실행한다', async () => {
    const s = site('a', ['local', 'prod'], ['prod']);
    await sessions.save(s.key('local'), make());
    await finished((await s.run('local')).runId);
    await finished((await s.run('prod')).runId);
    expect(used()).toEqual([make(), undefined]);
    expect(vi.mocked(runCase).mock.calls.every(([o]) => o.storageStatePath === undefined)).toBe(true);
  });
  it('손상된 세션으로는 실행도 스캔도 시작하지 않고, 기록도 만들지 않는다. 삭제하고 비로그인을 고르면 다시 된다', async () => {
    const s = site('a');
    put(ENC, 'x', OLD, s.key('local'));
    await expect(s.run()).rejects.toThrow(`a: local 환경의 '기본 세션' 세션을 쓸 수 없습니다. ${SESSION_DAMAGED} (TC-01)`);
    await expect(service.scan('http://local.a.test/', [], [])).rejects.toThrow(SESSION_DAMAGED);
    expect([runCase, crawlSite].map((f) => vi.mocked(f as typeof runCase).mock.calls.length)).toEqual([0, 0]);
    expect(service.store.listRuns()).toEqual([]);
    await service.checkSessions();
    expect(service.getState()).toMatchObject({ run: null, scanning: false, sites: [{ envs: [{ sessions: [{ status: 'damaged', at: null, note: SESSION_DAMAGED }] }] }] });
    await s.clear();
    await expect(s.run()).rejects.toThrow("a: local 환경의 '기본 세션' 세션에 로그인이 필요합니다. 로그인하거나 인증 헤더를 등록하거나 다른 세션을 골라 주세요. (TC-01)");
    s.guest();
    await finished((await s.run()).runId);
    expect(used()).toEqual([undefined]);
  });
  it('일괄 실행은 하나라도 막히면 어느 환경인지 모두 알리고 아무것도 시작하지 않는다', async () => {
    const [a, b, c] = [site('a'), site('b'), site('c')];
    await sessions.save(a.key('local'), make());
    put(ENC, 'x', OLD, b.key('local'));
    put(ENC, { version: 9 }, OLD, c.key('local'));
    const e = await service.startBatch().then(() => null, (x: Error) => x);
    expect(e!.message.split('\n')).toEqual([expect.stringMatching(/^b: local .*복호화할 수 없습니다/), expect.stringMatching(/^c: local .*업데이트/)]);
    expect(service.store.listRuns()).toEqual([]);
    expect(runCase).not.toHaveBeenCalled();
    await service.deleteSite(b.siteId);
    await c.clear();
    c.guest();
    await finished((await service.startBatch()).runId);
    await vi.waitFor(() => expect(used()).toEqual([make(), undefined]));
  });
  it('실행하는 동안 파일이 바뀌거나 사라져도 시작할 때 읽은 세션을 끝까지 쓴다', async () => {
    const [a, b] = [site('a'), site('b')];
    for (const s of [a, b]) await sessions.save(s.key('local'), make(`site-${s.siteId}`));
    const rejected: string[] = [];
    vi.mocked(runCase).mockImplementationOnce(async () => {
      for (const f of [() => b.clear(), () => b.login(), () => service.deleteSite(b.siteId)]) await f().catch((e: Error) => rejected.push(e.message));
      rmSync(at(ENC, b.key('local')));
      return result;
    });
    await service.startBatch();
    await vi.waitFor(() => expect(used()).toEqual([make(`site-${a.siteId}`), make(`site-${b.siteId}`)]));
    expect(rejected).toHaveLength(3);
    await vi.waitFor(() => expect(service.getState().run).toBeNull());
  });
  it('스캔은 등록된 환경의 세션을 메모리로 넘긴다', async () => {
    const s = site('a');
    await sessions.save(s.key('local'), make());
    vi.mocked(crawlSite).mockRejectedValue(new Error('여기까지'));
    await expect(service.scan('http://local.a.test/', [], [])).rejects.toThrow('여기까지');
    await expect(service.scan('http://new.test/', [], [])).rejects.toThrow('여기까지');
    expect(vi.mocked(crawlSite).mock.calls.map(([o]) => o.storageState)).toEqual([make(), undefined]);
  });

  it('암호화를 쓸 수 없으면 로그인 창을 열지 않는다', async () => {
    const s = site('a');
    os.available = false;
    await expect(s.login()).rejects.toThrow(/암호화 저장을 사용할 수 없어/);
    expect(openLoginSession).not.toHaveBeenCalled();
    expect(service.getState().login).toBeNull();
  });
  it('로그인 창은 기존 세션으로 열고, 손상됐으면 빈 창으로 열어 새 세션으로 고친다', async () => {
    const s = site('a');
    const k: SessionKey = s.key('local');
    await sessions.save(k, make('old'));
    const first = login();
    await s.login();
    expect(first.storage().state).toEqual(make('old'));
    first.close(false);
    await vi.waitFor(() => expect(service.getState().login).toBeNull());
    expect(await sessions.load(k)).toEqual(make('old'));

    put(ENC, 'x', OLD, k);
    put(PLAIN, '{', OLD, k);
    const second = login();
    await s.login();
    expect(second.storage().state).toBeUndefined();
    await second.storage().save(make('new'));
    second.close();
    await vi.waitFor(() => expect(service.getState().login).toBeNull());
    expect(names(k)).toEqual([ENC]);
    await finished((await s.run()).runId);
    expect(used()).toEqual([make('new')]);
  });

  describe('로그인하지 않고 창을 닫음', () => {
    /** core와 같이 동작하는 로그인 창. 창을 닫으면 saveOnClose가 false가 아닌 한 그때의 상태를 저장한다. */
    const window = () => {
      let storage!: LoginStorage;
      let finish!: (save: boolean, state: StorageState) => Promise<void>;
      vi.mocked(openLoginSession).mockImplementationOnce(async (_url, s) => {
        storage = s as LoginStorage;
        let resolve!: (v: { saved: boolean }) => void;
        const done = new Promise<{ saved: boolean }>((r) => { resolve = r; });
        let ended = false;
        finish = async (save, state) => { if (ended) return; ended = true; if (save) await storage.save(state); resolve({ saved: save }); };
        return { save: () => finish(true, make('new')), cancel: () => finish(false, EMPTY), done };
      });
      return { close: () => finish((storage as { saveOnClose?: boolean }).saveOnClose !== false, EMPTY) };
    };
    const closed = () => vi.waitFor(() => expect(service.getState().login).toBeNull());
    const lastLogin = () => events.filter(([n, p]) => n === 'changed' && (p as { login?: unknown }).login).at(-1)?.[1];
    const NEWER = { version: 99, data: '미래의 세션' };
    const CASES: [string, 'damaged' | 'unavailable', (k: SessionKey) => void][] = [
      ['손상된 암호화 파일', 'damaged', (k) => put(ENC, '깨짐', OLD, k)], ['깨진 평문', 'damaged', (k) => put(PLAIN, '{', OLD, k)],
      ['더 새로운 버전의 파일', 'unavailable', (k) => put(ENC, NEWER, OLD, k)],
    ];
    const snapshot = (k: SessionKey) => names(k).map((n) => [n, readFileSync(at(n, k)).toString('base64'), statSync(at(n, k)).mtimeMs]);

    it.each(CASES)('%s: 파일과 차단이 그대로이고, 완료를 눌러야 바뀐다', async (_name, state, broken) => {
      const s = site('a');
      const k: SessionKey = s.key('local');
      broken(k);
      const before = snapshot(k);
      for (const end of ['close', 'cancel'] as const) {
        const w = window();
        await s.login();
        expect(service.getState().login).toEqual({ envId: s.envs[0]!.id, profileKey: s.profileKey, envName: 'local', profileName: '기본 세션', replaces: state });
        await (end === 'close' ? w.close() : service.finishLogin(false));
        await closed();
        expect(snapshot(k)).toEqual(before);
        expect(lastLogin()).toEqual({ login: { saved: false, ...(end === 'cancel' ? {} : { error: expect.stringMatching(/저장하지 않았습니다.*그대로.*완료/) }) } });
        await service.checkSessions();
        expect(service.getState().sites[0]!.envs[0]!.sessions[0]!.status).toBe(state);
        await expect(s.run()).rejects.toThrow('a: local');
      }
      expect(service.store.listRuns()).toEqual([]);

      window();
      await s.login();
      await service.finishLogin(true);
      await closed();
      expect(names(k)).toEqual([ENC]);
      expect(await sessions.load(k)).toEqual(make('new'));
      expect(lastLogin()).toEqual({ login: { saved: true } });
      await finished((await s.run()).runId);
      expect(used()).toEqual([make('new')]);
    });
    it('잠시 읽지 못한 정상 세션은 창을 닫은 뒤 다시 읽힌다', async () => {
      const s = site('a');
      const k: SessionKey = s.key('local');
      await sessions.save(k, make('good'));
      disk.fail = (o, p) => o === 'read' && p.endsWith(ENC) && 'EBUSY';
      const w = window();
      await s.login();
      disk.fail = null;
      const before = snapshot(k);
      await w.close();
      await closed();
      expect(snapshot(k)).toEqual(before);
      expect(await sessions.load(k)).toEqual(make('good'));
    });
    it('앱을 종료해도 저장하지 않는다', async () => {
      const s = site('a');
      const k: SessionKey = s.key('local');
      put(ENC, NEWER, OLD, k);
      const before = snapshot(k);
      window();
      await s.login();
      await service.dispose();
      expect(snapshot(k)).toEqual(before);
      service = new Service(dir, '0', () => {}, 'github-light');
    });
    it('정상 세션과 첫 로그인은 창을 닫아도 저장한다', async () => {
      const s = site('a');
      const k: SessionKey = s.key('local');
      for (const old of [null, make('old')]) {
        if (old) await sessions.save(k, old);
        const w = window();
        await s.login();
        expect(service.getState().login).toMatchObject({ envId: s.envs[0]!.id, replaces: null });
        await w.close();
        await closed();
        expect(await sessions.load(k)).toEqual(EMPTY);
        expect(lastLogin()).toEqual({ login: { saved: true } });
      }
    });
  });

  it('환경이나 사이트를 지우면 그 세션을 모두 지우고, 남은 파일이 있으면 DB도 그대로 둔다', async () => {
    const s = site('a', ['local', 'staging', 'prod']);
    const k = s.key;
    for (const kind of ['local', 'staging', 'prod'] as const) for (const n of [ENC, PLAIN, `${PLAIN}.tmp`]) put(n, n === ENC ? 'x' : make(), OLD, k(kind));
    const keep = [{ ...envOf('prod', 'a'), key: s.env('prod').env_key }, { name: 'staging', url: 'http://other.test/', production: false, key: s.env('staging').env_key }];
    const confirmed = [s.key('local'), s.key('staging')].map((x) => `${x.envKey}/${x.profileKey}`);
    disk.fail = (o, p) => o === 'rm' && p.includes(s.key('staging').envKey) && p.endsWith(PLAIN) && 'EBUSY';
    await expect(service.updateSite(s.siteId, '새 이름', keep, confirmed)).rejects.toThrow(/모두 지우지 못했습니다/);
    expect(service.store.getSite(s.siteId)).toMatchObject({ name: 'a', envs: [{}, {}, {}] });
    disk.fail = null;
    await service.updateSite(s.siteId, '새 이름', keep, confirmed);
    expect([names(k('local')), names(k('staging')), names(k('prod')).length]).toEqual([[], [], 3]);

    disk.fail = (o, p) => o === 'rm' && p.endsWith(ENC) && 'EPERM';
    await expect(service.deleteSite(s.siteId)).rejects.toThrow(/EPERM/);
    expect(service.store.listSiteIds()).toEqual([s.siteId]);
    disk.fail = null;
    await service.deleteSite(s.siteId);
    expect(service.store.listSiteIds()).toEqual([]);
    expect(existsSync(join(dir, 'sessions', String(s.siteId)))).toBe(false);
  });
  it('사이트 폴더에 남은 것을 지우지 못하면 경로 없이 알리고, 사이트를 남겨 다시 삭제할 수 있다', async () => {
    const s = site('a');
    await sessions.save(s.key('local'), make());
    const folder = join(dir, 'sessions', String(s.siteId));
    mkdirSync(join(folder, '모르는 폴더', '안쪽'), { recursive: true });
    writeFileSync(join(folder, '메모.txt'), 'x');
    disk.fail = (o, p) => o === 'rm' && p === folder && 'EBUSY';
    const e = await service.deleteSite(s.siteId).then(() => null, (x: Error) => x);
    expect(e!.message).toMatch(/^로그인 세션 파일을 모두 지우지 못했습니다\(EBUSY\)/);
    expect(e!.message).not.toMatch(/sessions|메모|[\\/]/);
    expect(service.store.listSiteIds()).toEqual([s.siteId]);
    disk.fail = null;
    await service.deleteSite(s.siteId);
    expect(service.store.listSiteIds()).toEqual([]);
    expect(existsSync(folder)).toBe(false);
  });
  it('암호화를 쓸 수 없는 PC에서는 새로 로그인할 수 없지만, 환경이나 사이트를 지우면 세션도 지워진다', async () => {
    const s = site('a', ['local', 'prod']);
    for (const kind of ['local', 'prod'] as const) await sessions.save(s.key(kind), make());
    os.available = false;
    await expect(s.login()).rejects.toThrow(/암호화 저장을 사용할 수 없어/);
    await service.checkSessions();
    expect(service.getState().sites[0]!.envs.map((e) => e.sessions[0]!.status)).toEqual(['unavailable', 'unavailable']);
    await service.updateSite(s.siteId, 'a', [{ ...envOf('prod', 'a'), key: s.env('prod').env_key }], [`${s.key('local').envKey}/${s.profileKey}`]);
    expect([names(s.key('local')), names(s.key('prod'))]).toEqual([[], [ENC]]);
    await service.deleteSite(s.siteId);
    expect(existsSync(join(dir, 'sessions', String(s.siteId)))).toBe(false);
  });
  it('환경을 바꾸지 못하면 세션도 지우지 않는다', async () => {
    const [a, b] = [site('a'), site('b')];
    await sessions.save(a.key('local'), make());
    await expect(service.updateSite(a.siteId, 'a', [{ key: a.envs[0]!.env_key, name: 'local', url: b.envs[0]!.base_url, production: false }], [`${a.key().envKey}/${a.profileKey}`])).rejects.toThrow(/이미 다른 사이트/);
    expect(await sessions.load(a.key('local'))).toEqual(make());
  });

  it('화면으로 가는 값, 이벤트, 로그에 세션 내용이 없다', async () => {
    const logs = ['log', 'warn', 'error'].map((m) => vi.spyOn(console, m as 'log').mockImplementation(() => {}));
    const s = site('a', ['local', 'staging', 'prod']);
    put(PLAIN, make(), OLD, s.key('local'));
    put(PLAIN, `${JSON.stringify(make())}x`, OLD, s.key('staging'));
    await service.migrateSessions();
    await service.checkSessions(s.siteId);
    const errors = await s.run('staging').then(() => null, (e: Error) => [e.message, e.stack, String(e.cause)]);
    expect(errors).not.toBeNull();
    const views = service.store.getSite(s.siteId).envs;
    expect(Object.fromEntries(views.map((e) => [e.name, [e.sessions[0]!.status, e.sessions[0]!.at]]))).toEqual({ local: ['ready', OLD.getTime()], staging: ['damaged', null], prod: ['none', null] });
    const out = JSON.stringify([service.getState(), views, events, errors, logs.map((l) => l.mock.calls)]);
    for (const v of [SECRET, 'token-88f1', 'sid_fake', 'tok_fake']) expect(out).not.toContain(v);
  });
  it('한 세션의 실패가 앱 기동과 다른 사이트의 화면을 막지 않는다', async () => {
    const [a, b] = [site('a'), site('b')];
    for (const s of [a, b]) put(PLAIN, make(), OLD, s.key('local'));
    disk.fail = (o, p) => o !== 'rm' && p.includes(join('sessions', String(a.siteId))) && 'EIO';
    await service.migrateSessions();
    await service.checkSessions();
    expect(service.getState().sites.map((s) => s.envs[0]!.sessions[0]!.status)).toEqual(['unavailable', 'ready']);
  });
});
