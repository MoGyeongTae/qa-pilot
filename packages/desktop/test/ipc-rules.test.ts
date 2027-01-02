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
const startChaos = vi.fn(async () => ({ runId: 1 }));
const sessions = Object.fromEntries(['createSite', 'updateSite', 'saveProfile', 'deleteProfile', 'selectSession', 'startLogin', 'clearSession', 'saveHeader', 'deleteHeader', 'clearHeaders'].map((m) => [m, vi.fn()]));
const mainFrame = { url: 'app://ok' };
const call = (method: string, arg: unknown) => handlers.get(`qa:${method}`)!({ sender: { mainFrame }, senderFrame: mainFrame }, arg) as Promise<Envelope>;
const input = { caseId: 1, title: '제목', steps: '', expected: '', path: '' };
beforeEach(() => { vi.clearAllMocks(); registerIpc({ store: { updateCase }, addExpectedError, saveSettings, startChaos, ...sessions } as unknown as Service, '', () => true); });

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

describe('renderer가 보낸 인증 헤더', () => {
  const header = { envId: 1, profileKey: 'p0123456789ab', name: 'X-Api-Key', value: 'secret-1\r\n', replace: false };
  it('값은 다듬지 않고 넘겨 줄바꿈을 막을 수 있게 한다', async () => {
    expect((await call('saveHeader', header)).ok).toBe(true);
    expect(sessions.saveHeader).toHaveBeenCalledWith(1, header.profileKey, 'X-Api-Key', 'secret-1\r\n', false);
  });
  it.each<[string, string, unknown]>([
    ['비로그인', 'saveHeader', { ...header, profileKey: 'none' }], ['값의 타입', 'saveHeader', { ...header, value: ['secret-1'] }], ['너무 긴 값', 'saveHeader', { ...header, value: 'secret-1'.repeat(20_000) }],
    ['교체인지 알 수 없음', 'saveHeader', { ...header, replace: 'secret-1' }], ['이름이 없음', 'deleteHeader', { envId: 1, profileKey: header.profileKey }], ['경로 같은 키', 'clearHeaders', { envId: 1, profileKey: '../x' }],
  ])('%s: 거절하고 보낸 값을 되돌려 주지 않는다', async (_name, method, arg) => {
    const r = await call(method, arg);
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain('secret-1');
    for (const f of Object.values(sessions)) expect(f).not.toHaveBeenCalled();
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

describe('renderer가 보낸 엣지케이스 공격', () => {
  const arg = { siteId: 1, envId: 2, caseIds: [3], viewports: ['pc'], headed: false };
  it('정해진 값만 기본값을 채워 넘긴다', async () => {
    for (const [chaos, resolved] of [
      [{ mode: 'double_click' }, { mode: 'double_click', intervalMs: 80, windowMs: 1500 }],
      [{ mode: 'api_delay', delayMs: 5000 }, { mode: 'api_delay', delayMs: 5000, target: 'all_api' }],
      [{ mode: 'api_error', statusCode: 429, target: 'first_api' }, { mode: 'api_error', statusCode: 429, target: 'first_api' }],
    ]) {
      expect(await call('startChaos', { ...arg, chaos })).toEqual({ ok: true, value: { runId: 1 } });
      expect(startChaos).toHaveBeenLastCalledWith(1, 2, [3], ['pc'], false, resolved);
    }
  });
  it.each<[string, unknown]>([
    ['설정이 없음', undefined], ['null', null], ['모르는 종류', { mode: 'offline' }], ['정해지지 않은 지연', { mode: 'api_delay', delayMs: 60_000 }], ['지연의 타입', { mode: 'api_delay', delayMs: '3000' }],
    ['정해지지 않은 오류', { mode: 'api_error', statusCode: 200 }], ['모르는 대상', { mode: 'api_error', statusCode: 500, target: 'https://evil.test' }], ['너무 짧은 간격', { mode: 'double_click', intervalMs: 0 }],
    ['너무 긴 시간', { mode: 'double_click', windowMs: 1e9 }], ['모르는 항목', { mode: 'double_click', production: false }],
  ])('%s: 거절한다', async (_name, chaos) => {
    expect((await call('startChaos', { ...arg, chaos })).ok).toBe(false);
    expect(startChaos).not.toHaveBeenCalled();
  });
  it('화면 크기가 없거나 케이스가 숫자가 아니면 거절한다', async () => {
    for (const extra of [{ viewports: [] }, { caseIds: ['1'] }, { headed: 1 }]) expect((await call('startChaos', { ...arg, chaos: { mode: 'double_click' }, ...extra })).ok).toBe(false);
    expect(startChaos).not.toHaveBeenCalled();
  });
});
