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
const mainFrame = { url: 'app://ok' };
const call = (method: string, arg: unknown) => handlers.get(`qa:${method}`)!({ sender: { mainFrame }, senderFrame: mainFrame }, arg) as Promise<Envelope>;
const input = { caseId: 1, title: '제목', steps: '', expected: '', path: '' };
beforeEach(() => { vi.clearAllMocks(); registerIpc({ store: { updateCase }, addExpectedError, saveSettings } as unknown as Service, '', () => true); });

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
