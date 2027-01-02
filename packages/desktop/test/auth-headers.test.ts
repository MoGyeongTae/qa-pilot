import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { crawlSite, launchBrowser, MAX_AUTH_HEADERS as CORE_MAX, openLoginSession, parseQaSpec, runCase, serializeQaSpec, specHash, type CachedStep, type CaseRunResult, type LoginStorage, type StorageState } from '@qa-pilot/core';
import { dropKeys, MAX_AUTH_HEADERS } from '../src/shared/api';
import { Service } from '../src/main/service';
import { Store } from '../src/main/db';

const os = vi.hoisted(() => ({ available: true, backend: 'gnome_libsecret', key: 7, locked: false }));
vi.mock('electron', () => {
  const flip = (b: Buffer) => Buffer.from(b.map((x) => x ^ os.key));
  return { safeStorage: {
    isAsyncEncryptionAvailable: async () => os.available, getSelectedStorageBackend: () => os.backend,
    encryptStringAsync: async (s: string) => Buffer.concat([Buffer.from('v10'), flip(Buffer.from(`ok${s}`))]),
    decryptStringAsync: async (b: Buffer) => {
      if (os.locked) throw new Error('safeStorage.decryptStringAsync is temporarily unavailable.');
      const text = flip(b.subarray(3)).toString();
      if (!text.startsWith('ok')) throw new Error('Error while decrypting');
      return { result: text.slice(2) };
    },
  } };
});
const disk = vi.hoisted(() => ({ fail: null as null | ((op: string, path: string) => boolean) }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const check = (op: string, path: unknown) => { if (disk.fail?.(op, String(path))) throw Object.assign(new Error(`EBUSY: ${String(path)}`), { code: 'EBUSY' }); };
  return { ...fs, rmSync: (p: string, o: object) => { check('rm', p); fs.rmSync(p, o); }, renameSync: (a: string, b: string) => { check('rename', b); fs.renameSync(a, b); } };
});
vi.mock('@qa-pilot/core', async (original) => ({
  ...(await original<typeof import('@qa-pilot/core')>()),
  launchBrowser: vi.fn(async () => ({ close: async () => {} })), runCase: vi.fn(), crawlSite: vi.fn(), generateChecklist: vi.fn(async () => ({ suites: [] })), openLoginSession: vi.fn(), createProvider: vi.fn(() => ({ model: 'mock' })), disposeLocalCli: vi.fn(async () => {}),
}));

const DAY = 86_400_000;
const TOKEN = 'Zx9-header-secret-77';
const VALUE = `Bearer ${TOKEN}`;
const passed: CaseRunResult = { status: 'passed', summary: '', steps: [], diagnostics: [], durationMs: 1, usage: { inputTokens: 0, outputTokens: 0, llmCalls: 0 }, executionMode: 'cached' };
const cookies: StorageState = { cookies: [{ name: 'sid', value: 'v', domain: 'a', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }], origins: [] };

let dir: string;
let service: Service;
let events: [string, unknown][];
const open = () => { service = new Service(dir, '0', (name, payload) => { events.push([name, payload]); }, 'github-light'); };
beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(os, { available: true, backend: 'gnome_libsecret', key: 7, locked: false });
  disk.fail = null;
  vi.mocked(runCase).mockResolvedValue(passed);
  dir = mkdtempSync(join(tmpdir(), 'qa-pilot-headers-'));
  writeFileSync(join(dir, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: 'x' } }));
  events = [];
  open();
});
afterEach(async () => { vi.restoreAllMocks(); disk.fail = null; await service.dispose(); rmSync(dir, { recursive: true, force: true }); });

function site(name = 'a', n = 2) {
  const { siteId } = service.createSite(name, [{ name: 'QA', url: `http://qa.${name}.test/base`, production: false }, { name: 'Prod', url: `https://${name}.test/`, production: true }]);
  for (let i = 1; i <= n; i++) service.store.addCase(siteId, null, `${i}번`);
  const cases = service.store.casesForRun(siteId, null);
  const steps = [{ action: 'goto', intent: '진입', relativePath: '/' }, { action: 'assert_text_visible', intent: '확인', value: 'x' }] as CachedStep[];
  for (const c of cases) service.store.saveCache(c.id, 'pc', { version: 1, specHash: specHash(c), steps });
  const env = (label = 'QA') => service.store.listEnvs(siteId).find((e) => e.name === label)!;
  const { key } = service.saveProfile(siteId, null, '관리자', '', env().id);
  const folder = (label = 'QA', k = key) => join(dir, 'sessions', String(siteId), env(label).env_key, k);
  return {
    siteId, key, cases, env, folder, file: (label = 'QA') => join(folder(label), 'headers.enc'),
    add: (header = 'Authorization', value = VALUE, label = 'QA') => service.saveHeader(env(label).id, key, header, value, false),
    replace: (header: string, value: string) => service.saveHeader(env().id, key, header, value, true),
    remove: (header: string) => service.deleteHeader(env().id, key, header),
    clear: () => service.clearHeaders(env().id, key),
    login: async () => {
      vi.mocked(openLoginSession).mockImplementationOnce(async (_u, storage) => { await (storage as LoginStorage).save(cookies); return { save: async () => {}, cancel: async () => {}, done: Promise.resolve({ saved: true }) }; });
      await service.startLogin(env().id, key);
      await vi.waitFor(() => expect(service.getState().login).toBeNull());
    },
    state: async (label = 'QA') => { await service.checkSessions(); return service.store.getSite(siteId).envs.find((e) => e.name === label)!.sessions[0]!; },
    start: () => service.startRun(siteId, env().id, cases.map((c) => c.id), ['pc'], false, false),
    run: async () => {
      const { runId } = await service.startRun(siteId, env().id, cases.map((c) => c.id), ['pc'], false, false);
      await done(runId);
      return service.store.getRun(runId);
    },
  };
}
const done = (runId: number) => vi.waitFor(() => { expect(service.store.getRun(runId).status).toBe('done'); expect(service.getState().run).toBeNull(); });
const sent = () => vi.mocked(runCase).mock.calls.map(([o]) => o.extraHeaders);
const later = (ms: number) => { const now = Date.now(); vi.spyOn(Date, 'now').mockReturnValue(now + ms); };
const files = () => (existsSync(join(dir, 'sessions')) ? readdirSync(join(dir, 'sessions'), { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => f.name).sort() : []);
/** 어떤 표기로든 값이 들어 있는 파일 */
const leaks = (...values: string[]) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).filter((f) => {
  const b = readFileSync(join(f.parentPath, f.name));
  return values.some((v) => [Buffer.from(v), Buffer.from(v, 'utf16le'), ...[0, 1, 2].map((n) => Buffer.from(Buffer.concat([Buffer.alloc(n), Buffer.from(v)]).toString('base64').slice(n ? 4 : 0, -4)))].some((x) => b.includes(x)));
}).map((f) => f.name);

describe('저장', () => {
  it('디스크에는 이름도 값도 평문이나 base64, UTF-16으로 없고, 화면에는 이름과 상태만 넘긴다', async () => {
    const s = site();
    writeFileSync(join(dir, 'sanity'), Buffer.from(TOKEN, 'utf16le'));
    writeFileSync(join(dir, 'sanity64'), Buffer.from(`1${TOKEN}`).toString('base64'));
    expect(leaks(TOKEN).sort()).toEqual(['sanity', 'sanity64']);
    rmSync(join(dir, 'sanity')); rmSync(join(dir, 'sanity64'));
    expect(await s.add()).toEqual({ short: false });
    expect(await s.add('X-Env-Key', '12345')).toEqual({ short: true });
    expect(files()).toEqual(['headers.enc']);
    expect(leaks(TOKEN, 'X-Env-Key')).toEqual([]);
    expect(await s.state()).toEqual({
      profileKey: s.key, status: 'ready', at: null, expiresAt: expect.any(Number), note: null, login: { status: 'none', expiresAt: null, note: null },
      headerNames: ['Authorization', 'X-Env-Key'], headersStatus: 'ready', headersAt: expect.any(Number), headersExpiresAt: expect.any(Number), headersNote: null,
    });
    await s.run();
    expect(JSON.stringify([service.getState(), service.store.getSite(s.siteId), service.store.listRuns(), service.store.getResult(1), service.getBatch(), await service.countSessions(), events])).not.toMatch(/Zx9|12345/);
    await service.dispose();
    expect(leaks(TOKEN)).toEqual([]);
    open();
    expect(await s.state()).toMatchObject({ status: 'ready', headerNames: ['Authorization', 'X-Env-Key'] });
  });
  it('이름은 대소문자를 무시해 겹치지 않고, 교체하면 그 헤더의 값과 시각만 바뀐다', async () => {
    const s = site();
    await s.add();
    const first = (await s.state()).headersAt!;
    later(DAY);
    await s.add('X-Two', 'second-value');
    await expect(s.add('AUTHORIZATION', 'other-value')).rejects.toThrow('같은 이름의 헤더가 이미 있습니다');
    await s.replace('x-two', 'second-new');
    expect(await s.state()).toMatchObject({ headerNames: ['Authorization', 'X-Two'], headersAt: first, headersExpiresAt: first + 7 * DAY });
    await s.run();
    expect(sent()[0]).toEqual({ origin: 'http://qa.a.test/base', headers: { Authorization: VALUE, 'X-Two': 'second-new' } });
    await s.replace('Authorization', 'Bearer new-token');
    expect((await s.state()).headersAt).toBe(first + DAY + (Date.now() - first - DAY));
    await expect(s.replace('X-None', 'value')).rejects.toThrow('찾을 수 없습니다');
  });
  it('열 개까지 등록하고, 잘못된 것은 거부하면서 입력한 내용을 알리지 않고 기존 헤더를 남긴다', async () => {
    expect(MAX_AUTH_HEADERS).toBe(CORE_MAX);
    const s = site();
    for (let i = 0; i < 10; i++) await s.add(`X-${'n'.repeat(5)}-${i}`, `value-${i}`);
    await expect(s.add('X-More', 'value')).rejects.toThrow('10개까지');
    await s.remove('X-nnnnn-0');
    const before = readFileSync(s.file(), 'utf8');
    for (const [n, v] of [['Host', TOKEN], ['Cookie', TOKEN], ['X-A', `${TOKEN}\r\nX-B: 1`], ['X-A', `${TOKEN}\n`], ['X-A', `${TOKEN}\0`], ['X-A', ''], ['X-A', TOKEN.repeat(300)], ['x'.repeat(65), TOKEN], [VALUE, 'Authorization'], [TOKEN, TOKEN]] as const) {
      const e = await s.add(n, v).then(() => null, (x: Error) => x);
      expect(e?.message).toMatch(/[가-힣]/);
      expect(e!.message).not.toContain('Zx9');
    }
    expect(readFileSync(s.file(), 'utf8')).toBe(before);
    expect((await s.state()).headerNames).toHaveLength(9);
  });
  it('마지막 헤더를 지우면 파일과 빈 폴더도 없앤다', async () => {
    const s = site();
    await s.add();
    await s.remove('authorization');
    expect(files()).toEqual([]);
    expect(existsSync(join(dir, 'sessions', String(s.siteId)))).toBe(false);
    expect(await s.state()).toMatchObject({ status: 'none', headerNames: [] });
  });
  it('쓰다가 실패하면 기존 헤더가 그대로이고, 쓰다 만 임시 파일은 다음에 치운다', async () => {
    const s = site();
    await s.add();
    disk.fail = (op, p) => op === 'rename' && p.endsWith('headers.enc');
    const e = await s.replace('Authorization', 'Bearer changed-1').then(() => null, (x: Error) => x);
    expect(e!.message).toBe('인증 헤더를 저장하지 못했습니다(EBUSY). 기존 인증 헤더는 그대로입니다.');
    disk.fail = null;
    writeFileSync(`${s.file()}.tmp`, '쓰다 만 것');
    await s.run();
    expect(sent()[0]!.headers).toEqual({ Authorization: VALUE });
    expect(files()).toEqual(['headers.enc']);
  });
  it('Linux에서 고정 키로만 암호화할 수 있으면 저장하지 않는다', async () => {
    const s = site();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    for (const backend of ['basic_text', 'gnome_libsecret']) { os.backend = backend; await expect(s.add()).rejects.toThrow('암호화 저장을 사용할 수 없어'); }
    expect(files()).toEqual([]);
  });
  it('비로그인이나 없는 프로필에는 등록할 수 없다', async () => {
    const s = site();
    for (const k of ['none', 'p000000000000']) await expect(service.saveHeader(s.env().id, k, 'X-A', 'value', false)).rejects.toThrow('세션을 찾을 수 없습니다');
  });
});

describe('실행과 스캔', () => {
  const crawl = () => vi.mocked(crawlSite).mockImplementation(async (o) => { o.onProgress?.({ path: '/', visited: 1, queued: 0, maxPages: 1 } as never); return { title: 'a', origin: '', finalUrl: 'http://moved.test/', favicon: null, map: { site: 'a', base: '', pages: [], api: [] }, stats: { pages: 1, duplicatesSkipped: 0, failed: [], mapChars: 1 } }; });
  it('헤더만 있어도 실행하고, 이름만 기록한다. 헤더가 없는 케이스는 지금처럼 브라우저를 함께 쓴다', async () => {
    const s = site();
    await s.add();
    service.store.updateCase(s.cases[1]!.id, { title: '2번', steps: '', expected: '', path: '', sessionKey: 'none' });
    const run = await s.run();
    const [a, b] = vi.mocked(runCase).mock.calls.map(([o]) => o);
    expect(a).toMatchObject({ headless: true, extraHeaders: { origin: 'http://qa.a.test/base', headers: { Authorization: VALUE } } });
    expect([a!.browser, a!.storageState]).toEqual([undefined, undefined]);
    expect(b!.browser).toBeDefined();
    expect(b).not.toHaveProperty('extraHeaders');
    expect(launchBrowser).toHaveBeenCalledTimes(1);
    expect(run.results.map((r) => r.headerNames)).toEqual([['Authorization'], []]);
    expect(events.filter(([n]) => n === 'run').map(([, p]) => (p as { headerNames?: string[] }).headerNames).filter(Boolean)).toEqual(expect.arrayContaining([['Authorization'], []]));
    await s.login();
    service.store.updateCase(s.cases[1]!.id, { title: '2번', steps: '', expected: '', path: '', sessionKey: null });
    vi.mocked(launchBrowser).mockClear();
    await s.run();
    expect(vi.mocked(runCase).mock.lastCall![0]).toMatchObject({ storageState: cookies, extraHeaders: { headers: { Authorization: VALUE } } });
    expect(launchBrowser).not.toHaveBeenCalled();
  });
  it('시작할 때의 값과 이름을 끝까지 쓰고, 그동안 바꿀 수 없다', async () => {
    const s = site();
    await s.add();
    const errors: string[] = [];
    vi.mocked(runCase).mockImplementation(async () => {
      for (const f of [() => s.add('X-B', 'value'), () => s.replace('Authorization', 'changed'), () => s.remove('Authorization'), () => s.clear()]) await f().catch((e: Error) => errors.push(e.message));
      writeFileSync(s.file(), '손상');
      return passed;
    });
    await s.run();
    expect(errors).toHaveLength(8);
    expect(new Set(errors)).toEqual(new Set(['실행 중에는 변경할 수 없습니다. 실행을 중지한 뒤 다시 시도해 주세요.']));
    expect(sent().map((h) => h!.headers)).toEqual([{ Authorization: VALUE }, { Authorization: VALUE }]);
  });
  it('스캔은 등록한 환경의 주소로만 헤더를 넘기고, 스캔과 로그인 중에는 바꿀 수 없다', async () => {
    const s = site();
    await s.add();
    crawl();
    const scanning = service.scan('http://qa.a.test/other', [], [], s.env().id);
    await expect(s.add('X-B', 'value')).rejects.toThrow('스캔이 끝난 뒤');
    await scanning;
    expect(vi.mocked(crawlSite).mock.lastCall![0].extraHeaders).toEqual({ origin: 'http://qa.a.test/base', headers: { Authorization: VALUE } });
    expect(events.find(([n]) => n === 'scan')![1]).toMatchObject({ target: { headerNames: ['Authorization'] } });
    await service.scan('https://qa.a.test/', [], []);
    expect(vi.mocked(crawlSite).mock.lastCall![0]).not.toHaveProperty('extraHeaders');

    let finish!: (v: { saved: boolean }) => void;
    vi.mocked(openLoginSession).mockImplementationOnce(async () => ({ save: async () => {}, cancel: async () => {}, done: new Promise((r) => { finish = r; }) }));
    await service.startLogin(s.env().id, s.key);
    expect(JSON.stringify(vi.mocked(openLoginSession).mock.lastCall)).not.toContain('Zx9');
    await expect(s.remove('Authorization')).rejects.toThrow('로그인 창을 먼저 닫아 주세요');
    finish({ saved: false });
    await vi.waitFor(() => expect(service.getState().login).toBeNull());
  });
  it('둘 다 없으면 비로그인으로 넘어가지 않고 막는다', async () => {
    const s = site();
    await expect(s.start()).rejects.toThrow("'관리자' 세션에 로그인이 필요합니다. 로그인하거나 인증 헤더를 등록하거나");
  });
  it.each<[string, string, (s: ReturnType<typeof site>) => void]>([
    ['damaged', '복호화할 수 없습니다', (s) => writeFileSync(s.file(), '{}')], ['damaged', '복호화할 수 없습니다', () => { os.key = 9; }],
    ['unavailable', '열지 못했습니다', () => { os.locked = true; }], ['unavailable', '업데이트해 주세요', (s) => writeFileSync(s.file(), '{"version":9}')],
    ['unavailable', '읽지 못했습니다', (s) => { rmSync(s.file()); mkdirSync(s.file()); }], ['expired', '기한이 지났습니다: Authorization.', () => later(8 * DAY)], ['expired', '시계보다 늦어', () => later(-2 * DAY)],
  ])('헤더가 %s(%s)이면 쿠키가 정상이어도 실행, 일괄 실행, 스캔을 막고 고칠 수도 없다', async (status, note, breakIt) => {
    const s = site();
    await s.add();
    breakIt(s);
    if (os.locked || os.key !== 7) { await service.dispose(); open(); } // 키는 앱을 껐다 켠 사이에 바뀐다.
    else if (status !== 'expired') await s.login();
    crawl();
    const state = await s.state();
    expect(state).toMatchObject({ status, headersStatus: status, headersNote: expect.stringContaining(note) });
    for (const f of [s.start, () => service.startBatch(), () => service.scan('http://qa.a.test/', [], [], s.env().id)]) await expect(f()).rejects.toThrow(note);
    expect([runCase, crawlSite].map((f) => vi.mocked(f as typeof runCase).mock.calls.length)).toEqual([0, 0]);
    expect(service.store.listRuns()).toEqual([]);
    if (status === 'expired') return;
    // 다른 헤더를 조용히 버리지 않도록, 읽을 수 없는 파일에는 추가하지 않는다.
    await expect(s.add('X-New', 'value')).rejects.toThrow(note);
    expect(existsSync(s.file())).toBe(true);
  });
  it('쿠키가 손상되면 헤더가 정상이어도 막고, 쿠키만 지우면 헤더로 실행한다', async () => {
    const s = site();
    await s.add();
    writeFileSync(join(s.folder(), 'storageState.enc'), '손상');
    expect(await s.state()).toMatchObject({ status: 'damaged', login: { status: 'damaged' }, headersStatus: 'ready' });
    await expect(s.start()).rejects.toThrow('로그인 세션을 복호화할 수 없습니다');
    await service.clearSession(s.env().id, s.key);
    expect(await s.state()).toMatchObject({ status: 'ready', login: { status: 'none' }, headersStatus: 'ready' });
    await s.run();
    expect(sent()).toHaveLength(2);
  });
  it('손상된 헤더는 모두 지우고 다시 등록하면 된다', async () => {
    const s = site();
    await s.add();
    await s.login();
    writeFileSync(s.file(), '손상');
    await s.clear();
    expect(files()).toEqual(['storageState.enc']);
    await s.add();
    expect(await s.state()).toMatchObject({ status: 'ready', headerNames: ['Authorization'] });
  });
  it('기한은 헤더마다 세고, 하나라도 지나면 이름을 알린다', async () => {
    const s = site();
    await s.add('X-Old', 'old-value');
    later(5 * DAY);
    await s.add('X-New', 'new-value');
    vi.restoreAllMocks();
    later(8 * DAY);
    expect(await s.state()).toMatchObject({ status: 'expired', headersNote: expect.stringContaining('지났습니다: X-Old.') });
    await s.replace('X-Old', 'fresh-value');
    expect(await s.state()).toMatchObject({ status: 'ready' });
    await service.saveSettings({ ...service.store.getSettings(), sessionDays: '1' });
    expect(await s.state()).toMatchObject({ status: 'expired', headersNote: expect.stringContaining('지났습니다: X-New.') });
  });
});

describe('지우기', () => {
  it('주소의 출처가 바뀌면 쿠키와 헤더를 함께 알리고, 확인해야 지운다. 경로만 바뀌면 남는다', async () => {
    const s = site();
    await s.add();
    await s.login();
    await s.add('X-Prod', 'prod-value', 'Prod');
    const change = (url: string) => service.store.listEnvs(s.siteId).map((e) => ({ key: e.env_key, name: e.name, url: e.name === 'QA' ? url : e.base_url, production: e.production !== 0 }));
    expect(await service.updateSite(s.siteId, 'a', change('http://qa.a.test/moved'))).toEqual({ saved: true });
    const asked = await service.updateSite(s.siteId, 'a', change('http://qa.a.test:81/'));
    expect(asked).toEqual({ saved: false, drops: [{ envKey: s.env().env_key, envName: 'QA', reason: 'moved', sessions: [{ key: s.key, name: '관리자', login: true, headers: true }] }] });
    // 로그인만 확인했으면 헤더를 지우지 않는다.
    expect(await service.updateSite(s.siteId, 'a', change('http://qa.a.test:81/'), [`${s.env().env_key}/${s.key}`])).toMatchObject({ saved: false });
    expect(files()).toEqual(['headers.enc', 'headers.enc', 'storageState.enc']);
    expect(await service.updateSite(s.siteId, 'a', change('http://qa.a.test:81/'), asked.saved ? [] : dropKeys(asked.drops))).toEqual({ saved: true });
    expect([await s.state(), await s.state('Prod')]).toMatchObject([{ status: 'none' }, { status: 'ready', headerNames: ['X-Prod'] }]);
  });
  it.each<[string, (s: ReturnType<typeof site>) => Promise<unknown>]>([
    ['프로필', (s) => service.deleteProfile(s.siteId, s.key, 0)], ['사이트', (s) => service.deleteSite(s.siteId)], ['모두', () => service.clearAllSessions()],
  ])('%s 삭제는 모든 환경의 헤더 파일도 지우고, 남으면 DB도 그대로 둔다', async (_name, drop) => {
    const s = site();
    await s.add();
    await s.add('X-Prod', 'v-prod', 'Prod');
    writeFileSync(`${s.file()}.tmp`, 'x');
    disk.fail = (op, p) => op === 'rm' && p.endsWith('headers.enc');
    await expect(drop(s)).rejects.toThrow('(EBUSY)');
    expect(service.store.getSite(s.siteId).profiles).toHaveLength(1);
    disk.fail = null;
    await drop(s);
    expect(files()).toEqual([]);
  });
  it('등록되지 않은 폴더에 헤더 파일만 있어도 세고 지운다', async () => {
    const s = site();
    await s.add();
    await s.login();
    const lost = join(dir, 'sessions/98/e0123456789ab/p0123456789ab');
    mkdirSync(lost, { recursive: true });
    writeFileSync(join(lost, 'headers.enc'), readFileSync(s.file()));
    mkdirSync(join(dir, 'sessions/97/prod/default'), { recursive: true });
    writeFileSync(join(dir, 'sessions/97/prod/default/headers.enc.tmp'), 'x');
    expect(await service.countSessions()).toEqual({ total: 2, unavailable: 0, headers: 2 });
    await service.clearAllSessions();
    expect(existsSync(join(dir, 'sessions'))).toBe(false);
  });
});

describe('기록과 내보내기', () => {
  it('qa-spec.md에는 헤더의 이름도 값도 없다', async () => {
    const s = site();
    await s.add('X-Private-Name');
    const spec = serializeQaSpec(service.store.exportSpec(s.siteId));
    expect(parseQaSpec(spec).suites).toHaveLength(1);
    expect(spec).not.toMatch(/X-Private-Name|Zx9|헤더/);
  });
  it('v6 DB의 과거 결과는 그대로이고 기록 없음이며, 여러 번 옮겨도 같다. 도중에 실패하면 버전도 바뀌지 않는다', () => {
    const file = join(dir, 'v6.sqlite');
    const raw = <T>(f: (d: Database.Database) => T): T => { const d = new Database(file); try { return f(d); } finally { d.close(); } };
    raw((d) => {
      for (const f of ['v0.1', 'v0.2-a1', 'v0.2-a2', 'v0.2-a3', 'v0.2-b5', 'v0.2-b7']) d.exec(readFileSync(join(import.meta.dirname, `../../../fixtures/${f}-schema.sql`), 'utf8'));
      d.exec(`INSERT INTO sites (id, name, created_at) VALUES (1, 'a', 1); INSERT INTO test_suites VALUES (1, 1, 's', 1);
        INSERT INTO site_environments (site_id, env_key, name, base_url, host, session_key, sort) VALUES (1, 'e0123456789ab', 'QA', 'http://a/', 'a', 'default', 1);
        INSERT INTO session_profiles VALUES (1, 'default', '기본 세션', '', 1);
        INSERT INTO test_cases (id, suite_id, code, title, sort) VALUES (1, 1, 'TC-01', '첫', 1);
        INSERT INTO test_runs (id, site_id, env_key, env_name, base_url, headed, model, status, started_at, finished_at) VALUES (1, 1, 'e0123456789ab', 'QA', 'http://a/', 0, 'm', 'done', 1, 2);
        INSERT INTO run_results (id, run_id, case_id, case_code, case_title, viewport, status, session_key, session_name, started_at) VALUES (1, 1, 1, 'TC-01', '첫', 'pc', 'passed', 'default', '기본 세션', 1)`);
    });
    const version = () => raw((d) => d.pragma('user_version', { simple: true }));
    const rows = () => raw((d) => ['sites', 'site_environments', 'session_profiles', 'test_cases', 'test_runs', 'app_settings'].map((t) => (d.prepare(`SELECT * FROM ${t}`).all() as Record<string, unknown>[]).map(({ chaos_config_json: _, ...r }) => r)));
    const before = rows();
    const columns = (path: string) => { const d = new Database(path); try { return ['site_environments', 'session_profiles', 'test_runs', 'run_results', 'test_cases', 'id_floors'].map((t) => (d.pragma(`table_info(${t})`) as { name: string }[]).map((c) => c.name).filter((c) => !['header_names_json', 'chaos_config_json', 'chaos_report_json'].includes(c)).sort()); } finally { d.close(); } };
    // 픽스처가 실제 v6과 같은 열을 가졌는지 확인한다.
    expect(columns(file)).toEqual(columns(join(dir, 'qa-pilot.sqlite')));

    raw((d) => d.exec('ALTER TABLE run_results RENAME TO moved'));
    expect(() => new Store(file, () => null)).toThrow();
    expect(version()).toBe(6);
    raw((d) => d.exec('ALTER TABLE moved RENAME TO run_results'));
    for (let i = 0; i < 2; i++) {
      const store = new Store(file, () => null);
      expect(store.getResult(1)).toMatchObject({ headerNames: null, status: 'passed', session: { key: 'default', name: '기본 세션' } });
      if (i === 0) {
        const c = store.casesForRun(1, null)[0]!;
        const tag = { key: 'default', name: '기본 세션', memo: '' };
        expect([store.startResult(1, c, 'pc', 'ai', tag), store.startResult(1, c, 'pc', 'ai', tag, ['X-A'])].map((id) => store.getResult(id).headerNames)).toEqual([[], ['X-A']]);
      }
      store.close();
      expect(version()).toBe(8);
      expect(rows()).toEqual(before);
      raw((d) => d.pragma('user_version = 6'));
    }
  });
});
