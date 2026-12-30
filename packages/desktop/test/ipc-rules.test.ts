import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Service } from '../src/main/service';
import { registerIpc } from '../src/main/ipc';
import type { Envelope } from '../src/shared/api';

const handlers = vi.hoisted(() => new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>());
vi.mock('electron', () => ({
  app: { isPackaged: true }, dialog: {}, shell: {}, nativeTheme: {},
  BrowserWindow: { fromWebContents: () => ({ webContents: { send() {} } }) },
  ipcMain: { handle: (name: string, f: never) => handlers.set(name, f) },
}));

const updateCase = vi.fn();
const addExpectedError = vi.fn(() => ({ code: 'TC-01', rule: 'x' }));
const saveSettings = vi.fn();
const sessions = Object.fromEntries(['createSite', 'updateSite', 'saveProfile', 'deleteProfile', 'selectSession', 'startLogin', 'clearSession'].map((m) => [m, vi.fn()]));
const mainFrame = { url: 'app://ok' };
const call = (method: string, arg: unknown) => handlers.get(`qa:${method}`)!({ sender: { mainFrame }, senderFrame: mainFrame }, arg) as Promise<Envelope>;
const input = { caseId: 1, title: '제목', steps: '', expected: '', path: '' };
beforeEach(() => { vi.clearAllMocks(); registerIpc({ store: { updateCase }, addExpectedError, saveSettings, ...sessions } as unknown as Service, '', () => true); });

describe('renderer가 보낸 예상 오류', () => {
  it('맞는 규칙은 넘기고, 보내지 않았으면 기존 규칙을 건드리지 않는다', async () => {
    const expectedErrors = [{ kind: 'http', status: 403, pattern: '/api', required: true }];
    expect((await call('updateCase', { ...input, expectedErrors })).ok).toBe(true);
    expect(updateCase.mock.lastCall![1]).toMatchObject({ expectedErrors });
    await call('updateCase', input);
    expect(updateCase.mock.lastCall![1]).not.toHaveProperty('expectedErrors');
  });
  it.each([
    ['범위 밖 상태 코드', [{ kind: 'http', status: 200 }]], ['상태 코드의 타입', [{ kind: 'http', status: '403' }]], ['긴 패턴', [{ kind: 'console', pattern: 'x'.repeat(201) }]],
    ['너무 많은 규칙', Array.from({ length: 21 }, (_, i) => ({ kind: 'http', status: 410 + i }))], ['모르는 종류', [{ kind: 'network' }]], ['배열이 아님', {}], ['null', null],
  ])('%s: 저장하지 않는다', async (_name, expectedErrors) => {
    expect(await call('updateCase', { ...input, expectedErrors })).toMatchObject({ ok: false, error: expect.any(String) });
    expect(updateCase).not.toHaveBeenCalled();
  });
  it('추가할 오류의 위치가 정수가 아니면 거절한다', async () => {
    for (const arg of [{ resultId: 1, index: -1 }, { resultId: 1, index: 0.5 }, { resultId: 1 }, { resultId: 0, index: 0 }]) expect((await call('addExpectedError', arg)).ok).toBe(false);
    expect(addExpectedError).not.toHaveBeenCalled();
    expect(await call('addExpectedError', { resultId: 1, index: 0 })).toEqual({ ok: true, value: { code: 'TC-01', rule: 'x' } });
  });
});

describe('renderer가 보낸 환경과 세션', () => {
  const env = { name: 'QA', url: 'http://a/', production: false };
  const profileKey = 'p0123456789ab';
  it.each<[string, string, unknown]>([
    ['운영 표시가 없음', 'createSite', { name: '', envs: [{ name: 'QA', url: 'http://a/' }] }], ['환경이 13개', 'createSite', { name: '', envs: Array(13).fill(env) }],
    ['경로 같은 환경 키', 'updateSite', { siteId: 1, name: 'a', envs: [{ ...env, key: '../x' }], confirmed: [] }], ['확인 목록이 없음', 'updateSite', { siteId: 1, name: 'a', envs: [env] }],
    ['경로 같은 프로필 키', 'startLogin', { envId: 1, profileKey: '../default' }], ['비로그인에 로그인', 'startLogin', { envId: 1, profileKey: 'none' }], ['프로필 키가 없음', 'clearSession', { envId: 1 }],
    ['모르는 세션', 'selectSession', { envId: 1, key: 'missing' }], ['이름의 타입', 'saveProfile', { siteId: 1, name: 1, memo: '' }], ['케이스 수가 없음', 'deleteProfile', { siteId: 1, key: profileKey }],
    ['케이스의 모르는 세션', 'updateCase', { ...input, sessionKey: 'missing' }],
  ])('%s: 거절한다', async (_name, method, arg) => {
    expect((await call(method, arg)).ok).toBe(false);
    for (const f of [...Object.values(sessions), updateCase]) expect(f).not.toHaveBeenCalled();
  });
  it('맞는 값은 넘기고, 보내지 않은 케이스의 세션은 건드리지 않는다', async () => {
    await call('updateSite', { siteId: 1, name: 'a', envs: [{ ...env, key: 'prod' }, env], confirmed: ['prod/default'] });
    expect(sessions.updateSite).toHaveBeenCalledWith(1, 'a', [{ ...env, key: 'prod' }, env], ['prod/default']);
    for (const sessionKey of [null, 'none', profileKey, 'default']) { await call('updateCase', { ...input, sessionKey }); expect(updateCase.mock.lastCall![1]).toMatchObject({ sessionKey }); }
    await call('updateCase', input);
    expect(updateCase.mock.lastCall![1]).not.toHaveProperty('sessionKey');
  });
});
