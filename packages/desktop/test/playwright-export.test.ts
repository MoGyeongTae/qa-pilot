import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openLoginSession, specHash, type CachedStep, type LoginStorage, type StorageState } from '@qa-pilot/core';
import { registerIpc } from '../src/main/ipc';
import { Service } from '../src/main/service';
import type { Envelope, PlaywrightPreview } from '../src/shared/api';

const el = vi.hoisted(() => ({ handlers: new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>(), clip: { text: '', stuck: false }, dialog: { showSaveDialog: vi.fn() } }));
vi.mock('electron', () => ({
  app: { isPackaged: true }, dialog: el.dialog, shell: {}, nativeTheme: {},
  clipboard: { writeText: async (s: string) => { if (!el.clip.stuck) el.clip.text = s.replace(/\n/g, '\r\n'); }, readText: async () => el.clip.text },
  BrowserWindow: { fromWebContents: () => ({ webContents: { send() {} } }) },
  ipcMain: { handle: (name: string, f: never) => el.handlers.set(name, f) },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (s: string) => Buffer.from(`v10${Buffer.from(s).toString('hex')}`),
    decryptStringAsync: async (b: Buffer) => { const t = Buffer.from(b.toString().slice(3), 'hex').toString(); if (!t) throw new Error('Error while decrypting'); return { result: t }; },
  },
}));
vi.mock('@qa-pilot/core', async (original) => ({ ...(await original<typeof import('@qa-pilot/core')>()), openLoginSession: vi.fn() }));

const TOKEN = 'Zx9-header-secret-77';
const COOKIE = 'cookie-secret-4417';
const cookies: StorageState = { cookies: [{ name: 'sid', value: COOKIE, domain: 'a', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }], origins: [] };
const STEPS: CachedStep[] = [{ action: 'goto', intent: '진입', relativePath: '/' }, { action: 'assert_text_visible', intent: '확인', value: '주문 목록' }];
const mainFrame = { url: 'app://ok' };
const call = (method: string, arg: unknown) => el.handlers.get(`qa:${method}`)!({ sender: { mainFrame }, senderFrame: mainFrame }, arg) as Promise<Envelope>;

let dir: string;
let service: Service;
beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(el.clip, { text: '', stuck: false });
  dir = mkdtempSync(join(tmpdir(), 'qa-pilot-export-'));
  writeFileSync(join(dir, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: 'x' } }));
  service = new Service(dir, '0', () => {}, 'github-light');
  registerIpc(service, '', () => true);
});
afterEach(async () => { vi.restoreAllMocks(); await service.dispose(); rmSync(dir, { recursive: true, force: true }); });

function site(n = 3) {
  const { siteId } = service.createSite('내 가게', [{ name: 'QA', url: 'http://qa.shop.test/base', production: false }, { name: 'Prod', url: 'https://shop.test/', production: true }]);
  for (let i = 1; i <= n; i++) service.store.addCase(siteId, null, `${i}번`);
  const cases = service.store.casesForRun(siteId, null);
  const env = (label = 'QA') => service.store.listEnvs(siteId).find((e) => e.name === label)!;
  const s = {
    siteId, cases, env,
    cache: (i: number, steps = STEPS, viewport: 'pc' | 'mobile' = 'pc') => {
      const c = service.store.casesForRun(siteId, [cases[i]!.id])[0]!;
      expect(service.store.saveCache(c.id, viewport, { version: 1, specHash: specHash(c), steps })).toBe(true);
    },
    update: (i: number, change: object) => { const c = service.store.casesForRun(siteId, [cases[i]!.id])[0]!; service.store.updateCase(c.id, { title: c.title, steps: c.steps, expected: c.expected, path: c.path, ...change }); },
    profile: (name: string, use = false) => service.saveProfile(siteId, null, name, '', use ? env().id : null).key,
    login: async (key: string) => {
      vi.mocked(openLoginSession).mockImplementationOnce(async (_u, storage) => { await (storage as LoginStorage).save(cookies); return { save: async () => {}, cancel: async () => {}, done: Promise.resolve({ saved: true }) }; });
      await service.startLogin(env().id, key);
      await vi.waitFor(() => expect(service.getState().login).toBeNull());
    },
    headersFile: (key: string, label = 'QA') => join(dir, 'sessions', String(siteId), env(label).env_key, key, 'headers.enc'),
    preview: (i?: number, label = 'QA') => service.playwright.preview({ siteId, envId: env(label).id, ...(i === undefined ? {} : { caseId: cases[i]!.id }) }),
  };
  return s;
}
const reasons = (p: PlaywrightPreview) => p.excluded.map((x) => [x.code, x.viewport, x.reason]);

describe('내보낼 케이스', () => {
  it('선택 상태와 상관없이 쓸 수 있는 캐시를 모두 넣고, 고른 환경의 주소와 지금 설정을 쓴다', async () => {
    const s = site();
    s.cache(0); s.cache(0, STEPS, 'mobile'); s.cache(1);
    service.store.setCasesEnabled([s.cases[1]!.id], false);
    service.store.saveSettings({ ...service.store.getSettings(), failOn4xx: true, failOnConsoleError: true, timeoutSec: 77 });
    const p = await s.preview();
    expect(p).toMatchObject({ cases: 2, tests: 3, uncached: 1, envName: 'QA', fileName: 'qa-내-가게-QA.spec.ts', notices: [] });
    expect(p.code).toContain('?? "http://qa.shop.test/base"');
    expect(p.code).toContain('failOn4xx: true, failOnConsoleError: true');
    expect(p.code).toContain('timeout: 77000');
    expect(p.code!.match(/^ *test\(/gm)).toHaveLength(3);
    expect(reasons(p)).toEqual([['TC-03', null, '저장된 캐시가 없습니다. AI 실행이 통과하면 만듭니다.']]);
    const prod = await s.preview(undefined, 'Prod');
    expect(prod.code).toContain('?? "https://shop.test/"');
    expect(prod.notices).toEqual([expect.stringContaining('운영 환경')]);
  });
  it('케이스 하나만 고르면 그 케이스만 넣는다', async () => {
    const s = site();
    s.cache(0); s.cache(1);
    const p = await s.preview(1);
    expect(p).toMatchObject({ cases: 1, tests: 1, uncached: 0, excluded: [], fileName: 'qa-내-가게-TC-02.spec.ts' });
    expect(p.code).not.toContain('TC-01');
  });
  it('캐시가 하나도 없으면 코드 없이 이유를 알리고, 복사도 저장도 할 것이 없다', async () => {
    const s = site(2);
    const p = await s.preview();
    expect(p).toMatchObject({ code: null, cases: 0, uncached: 2 });
    expect(p.excluded).toHaveLength(2);
    await expect(service.playwright.fresh(p.id)).rejects.toThrow('다시 열어');
  });
  it('바뀐 내용, 읽을 수 없는 캐시, 한 화면 크기만 쓸 수 없는 것, 손상된 규칙을 이유와 함께 뺀다', async () => {
    const s = site(4);
    for (const i of [0, 1, 3]) s.cache(i);
    s.update(0, { expected: '바뀜' });
    s.cache(2); s.cache(2, STEPS, 'mobile');
    const db = (service.store as unknown as { db: { raw: { exec(sql: string): void } } }).db.raw;
    db.exec(`UPDATE cached_steps SET steps_json = '{' WHERE case_id = ${s.cases[1]!.id} OR (case_id = ${s.cases[2]!.id} AND viewport = 'mobile')`);
    db.exec(`UPDATE test_cases SET expected_errors_json = '{' WHERE id = ${s.cases[3]!.id}`);
    const p = await s.preview();
    expect(p).toMatchObject({ cases: 1, tests: 1, uncached: 2 });
    expect(reasons(p)).toEqual([
      ['TC-01', null, expect.stringContaining('내용이 바뀌어')], ['TC-02', null, expect.stringContaining('읽을 수 없습니다')],
      ['TC-03', 'mobile', expect.stringContaining('읽을 수 없습니다')], ['TC-04', null, expect.stringContaining('예상 오류 규칙이 손상')],
    ]);
  });
  it('다른 사이트의 환경은 거절한다', async () => {
    const other = service.createSite('b', [{ name: 'QA', url: 'http://b.test/', production: false }]).siteId;
    await expect(service.playwright.preview({ siteId: site().siteId, envId: service.store.listEnvs(other)[0]!.id })).rejects.toThrow('속하지 않습니다');
  });
});

describe('세션', () => {
  it('케이스마다 정한 세션을 환경 변수로만 넣고, 쿠키와 헤더 값은 넣지 않는다', async () => {
    const s = site(4);
    const admin = s.profile('관리자', true);
    const buyer = s.profile('구매자');
    const empty = s.profile('빈 세션');
    await s.login(admin);
    await service.saveHeader(s.env().id, buyer, 'X-Api-Key', TOKEN, false);
    s.update(1, { sessionKey: buyer }); s.update(2, { sessionKey: 'none' }); s.update(3, { sessionKey: empty });
    for (const i of [0, 1, 2, 3]) s.cache(i);
    const p = await s.preview();
    expect(p.cases).toBe(3);
    expect(p.code).toMatch(/storageState: "QA_STORAGE_STATE_[0-9A-F]{8}"/);
    expect(p.code).toMatch(/"X-Api-Key": "QA_HEADER_X_API_KEY_[0-9A-F]{8}"/);
    expect(JSON.stringify(p)).not.toContain(TOKEN);
    expect(JSON.stringify(p)).not.toContain(COOKIE);
    expect(p.notices).toEqual([expect.stringContaining('환경 변수')]);
    expect(reasons(p)).toEqual([['TC-04', null, expect.stringContaining("'빈 세션' 세션에 로그인 상태도 인증 헤더도 없습니다")]]);
  });
  it('삭제한 세션과 찾지 못한 세션을 쓰는 케이스는 비로그인으로 바꾸지 않고 뺀다', async () => {
    const s = site(3);
    const [a, b] = [s.profile('A'), s.profile('B', true)];
    s.update(0, { sessionKey: a }); s.update(2, { sessionKey: 'none' });
    for (const i of [0, 1, 2]) s.cache(i);
    await service.deleteProfile(s.siteId, a, 1);
    await service.deleteProfile(s.siteId, b, 0);
    const p = await s.preview();
    expect(p.cases).toBe(1);
    expect(reasons(p)).toEqual([['TC-01', null, expect.stringContaining('삭제되었습니다')], ['TC-02', null, expect.stringContaining('삭제되었습니다')]]);
  });
});

describe('비밀 값', () => {
  const fill = (value: string): CachedStep[] => [STEPS[0]!, { action: 'fill', intent: '입력', locator: { by: 'label', value: '이름' }, value }, STEPS[1]!];
  it.each(['QA', 'Prod'])('다른 환경이나 쓰지 않는 세션에 나중에 등록한 값이라도 캐시에 있으면 그 케이스를 뺀다: %s', async (label) => {
    const s = site(2);
    s.cache(0, fill(`a ${TOKEN}`)); s.cache(1);
    expect((await s.preview()).cases).toBe(2);
    await service.saveHeader(s.env(label).id, s.profile('쓰지 않음'), 'Authorization', `Bearer ${TOKEN}`, false);
    const p = await s.preview();
    expect(p.cases).toBe(1);
    expect(p.excluded).toHaveLength(1);
    expect(JSON.stringify(p)).not.toContain(TOKEN);
  });
  it('저장된 API Key도 찾고, 열 수 없는 키가 있으면 알린다', async () => {
    const s = site(1);
    s.cache(0, fill('plain-api-key-value'));
    await service.setApiKey('gemini', 'plain-api-key-value');
    expect(await s.preview()).toMatchObject({ code: null, cases: 0, uncached: 0, excluded: [{ code: 'TC-01', viewport: 'pc' }] });
    await service.setApiKey('gemini', '');
    vi.spyOn((service as unknown as { secrets: { get(p: string): Promise<string> } }).secrets, 'get').mockRejectedValue(new Error('잠김'));
    await service.setApiKey('openai', 'other-api-key');
    expect((await s.preview()).notices).toEqual([expect.stringContaining('API Key 1개를 열 수 없어')]);
  });
  it('6자보다 짧은 값이 있으면 다 거르지 못한다고 알린다', async () => {
    const s = site(1);
    s.cache(0);
    await service.saveHeader(s.env().id, s.profile('A'), 'X-Env', '123', false);
    expect((await s.preview()).notices).toEqual([expect.stringContaining('6자보다 짧은')]);
  });
  it('환경 주소에 있으면 전체를 막고 값은 알리지 않는다', async () => {
    const s = site(1);
    s.cache(0);
    await service.saveHeader(s.env().id, s.profile('A'), 'X-Api-Key', 'shop.test', false);
    const e = await s.preview().catch((x: Error) => x);
    expect(e).toBeInstanceOf(Error);
    expect((e as Error).message).toContain('환경 주소');
    expect((e as Error).message).not.toContain('shop.test');
  });
  it('어느 환경이든 헤더 파일을 읽을 수 없으면 막고, 어디의 어떤 세션인지와 고치는 방법을 알린다. 기한만 지났으면 막지 않는다', async () => {
    const s = site(1);
    s.cache(0);
    const key = s.profile('관리자');
    await service.saveHeader(s.env('Prod').id, key, 'Authorization', `Bearer ${TOKEN}`, false);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 30 * 86_400_000);
    expect((await s.preview()).cases).toBe(1);
    writeFileSync(s.headersFile(key, 'Prod'), 'broken');
    await expect(s.preview()).rejects.toThrow(/내보내지 않았습니다\.\nProd 환경의 '관리자' 세션: .*다시 등록해 주세요/);
  });
});

describe('복사와 저장', () => {
  const open = async (s: ReturnType<typeof site>) => { const r = await call('previewPlaywright', { siteId: s.siteId, envId: s.env().id }); if (!r.ok) throw new Error(r.error); return r.value as PlaywrightPreview; };
  it('미리 본 것과 같은 코드를 복사하고 저장한다. renderer가 보낸 내용과 경로는 쓰지 않는다', async () => {
    const s = site(1);
    s.cache(0);
    const p = await open(s);
    const file = join(dir, 'out.spec.ts');
    el.dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: file });
    expect(await call('copyPlaywright', { id: p.id, code: '다른 내용' })).toEqual({ ok: true, value: true });
    expect(el.clip.text.replace(/\r\n/g, '\n')).toBe(p.code);
    expect(await call('savePlaywright', { id: p.id, code: '다른 내용', file: join(dir, 'x') })).toEqual({ ok: true, value: { status: 'saved', file } });
    expect(readFileSync(file, 'utf8')).toBe(p.code);
    expect(el.dialog.showSaveDialog.mock.lastCall![1]).toMatchObject({ defaultPath: p.fileName });
  });
  it('취소하면 쓰지 않고, 쓰지 못하면 경로 없이 이유를 알린다', async () => {
    const s = site(1);
    s.cache(0);
    const { id } = await open(s);
    el.dialog.showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: '' });
    expect(await call('savePlaywright', { id })).toEqual({ ok: true, value: { status: 'cancelled' } });
    el.dialog.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: join(dir, 'none', 'x.spec.ts') });
    const r = await call('savePlaywright', { id });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('저장하지 못했습니다(ENOENT)') });
    expect(JSON.stringify(r)).not.toContain('none');
    el.clip.stuck = true;
    expect(await call('copyPlaywright', { id })).toMatchObject({ ok: false, error: expect.stringContaining('복사하지 못했습니다') });
  });
  it.each<[string, (s: ReturnType<typeof site>) => unknown]>([
    ['캐시', (s) => s.cache(0, [STEPS[0]!, { ...STEPS[1]!, value: '바뀜' }])], ['캐시 초기화', (s) => service.store.clearCache(s.cases[0]!.id)], ['케이스', (s) => s.update(1, { title: '새 제목' })],
    ['설정', () => service.store.saveSettings({ ...service.store.getSettings(), failOn4xx: !service.store.getSettings().failOn4xx })], ['세션', (s) => service.saveHeader(s.env().id, s.profile('A', true), 'X-Api-Key', TOKEN, false)],
  ])('미리 본 뒤에 바뀌면 복사하지도 저장하지도 않는다: %s', async (_name, change) => {
    const s = site(2);
    s.cache(0); s.cache(1);
    const { id } = await open(s);
    const file = join(dir, 'out.spec.ts');
    // 저장 창이 열려 있는 동안 바뀐 것도 잡는다.
    el.dialog.showSaveDialog.mockImplementationOnce(async () => { await change(s); return { canceled: false, filePath: file }; });
    expect(await call('savePlaywright', { id })).toEqual({ ok: true, value: { status: 'changed' } });
    expect(() => readFileSync(file)).toThrow('ENOENT');
    expect(await call('savePlaywright', { id })).toEqual({ ok: true, value: { status: 'changed' } });
    expect(el.dialog.showSaveDialog).toHaveBeenCalledTimes(1);
    expect(await call('copyPlaywright', { id })).toEqual({ ok: true, value: false });
    expect(el.clip.text).toBe('');
  });
  it('모르는 id와 잘못된 인자는 거절하고, 겹쳐 부르면 나중에 부른 것이 남는다', async () => {
    const s = site(1);
    s.cache(0);
    const [a, b] = await Promise.all([open(s), open(s)]);
    expect((await call('copyPlaywright', { id: a.id })).ok).toBe(false);
    expect((await call('copyPlaywright', { id: b.id })).ok).toBe(true);
    for (const arg of [{}, { id: 1 }, { id: '' }, null]) for (const m of ['copyPlaywright', 'savePlaywright']) expect((await call(m, arg)).ok).toBe(false);
    for (const arg of [{ siteId: s.siteId }, { siteId: s.siteId, envId: s.env().id, caseId: 0 }, { siteId: s.siteId, envId: '1' }]) expect((await call('previewPlaywright', arg)).ok).toBe(false);
    expect(el.dialog.showSaveDialog).not.toHaveBeenCalled();
  });
});
