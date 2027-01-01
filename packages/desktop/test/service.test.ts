import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProvider, LocalCliProvider, resolveCli, runCase, specHash, type CachedStep, type CaseRunResult, type CrawlResult } from '@qa-pilot/core';
import type { Settings } from '../src/shared/api';
import { Service } from '../src/main/service';

/** 키를 해독하면 기록한다. 암호화는 되돌릴 수 있기만 하면 된다. */
const decrypt = vi.hoisted(() => vi.fn(async (b: Buffer) => ({ result: b.toString().replace('enc:', '') })));
vi.mock('electron', () => ({ safeStorage: { isAsyncEncryptionAvailable: async () => true, encryptStringAsync: async (s: string) => Buffer.from(`enc:${s}`), decryptStringAsync: decrypt } }));
const complete = vi.hoisted(() => vi.fn());
vi.mock('@qa-pilot/core', async (original) => {
  const provider = { model: 'mock', complete };
  return {
    ...(await original<typeof import('@qa-pilot/core')>()),
    createProvider: vi.fn(() => provider), LocalCliProvider: vi.fn(function () { return provider; }), resolveCli: vi.fn(() => ({})), disposeLocalCli: vi.fn(async () => {}),
    launchBrowser: vi.fn(async () => ({ close: async () => {} })), runCase: vi.fn(),
  };
});

const KEY = 'compat-server-key';
const COMPAT = 'https://compat.example/v1';
const DAMAGED = /저장된 설정이 손상되어.*다시 저장해 주세요/;
const passed: CaseRunResult = { status: 'passed', summary: '', steps: [], diagnostics: [], durationMs: 1, usage: { inputTokens: 0, outputTokens: 0, llmCalls: 0 }, executionMode: 'cached' };

let dir: string;
let service: Service;
let defaults: Settings;
beforeEach(async () => {
  vi.clearAllMocks();
  complete.mockResolvedValue({ text: '확인' });
  vi.mocked(runCase).mockResolvedValue(passed);
  dir = mkdtempSync(join(tmpdir(), 'qa-pilot-service-'));
  service = new Service(dir, '0', () => {}, 'github-light');
  defaults = service.store.getSettings();
  await service.setApiKey('openai', KEY);
  await service.setApiKey('anthropic', 'anthropic-key');
});
afterEach(async () => { await service.dispose(); rmSync(dir, { recursive: true, force: true }); });

function put(value: unknown) {
  const db = new Database(join(dir, 'qa-pilot.sqlite'));
  try { db.prepare("INSERT OR REPLACE INTO app_settings VALUES ('settings', ?)").run(typeof value === 'string' ? value : JSON.stringify(value)); } finally { db.close(); }
}
const openai = (extra: object = {}) => ({ ...defaults, provider: 'openai' as const, openaiBaseUrl: COMPAT, ...extra });
/** 주소만 형식이 다름, 전체가 깨짐, CLI를 쓰던 설정에서 연결 방식이나 CLI 항목이 깨짐, 고를 수 없는 값 */
const BROKEN: [string, () => unknown][] = [
  ['주소의 타입이 틀림', () => openai({ openaiBaseUrl: 5 })],
  ['주소가 null', () => openai({ openaiBaseUrl: null })],
  ['JSON이 깨짐', () => JSON.stringify(openai()).slice(0, -5)],
  ['빈 문자열', () => ''],
  ['객체가 아님', () => '[]'],
  ['null', () => 'null'],
  ['연결 방식의 타입이 틀림', () => ({ ...defaults, connection: 1 })],
  ['CLI 설정의 타입이 틀림', () => ({ ...defaults, connection: 'cli', cli: 'codex' })],
  ['CLI 인자의 타입이 틀림', () => ({ ...defaults, connection: 'cli', cli: { ...defaults.cli, customArgs: [1] } })],
  ['모델 이름의 타입이 틀림', () => ({ ...defaults, models: { ...defaults.models, gemini: { run: 'g', draft: 3 } } })],
  ['모르는 연결 방식', () => ({ ...defaults, connection: 'mcp' })],
  ['모르는 제공자', () => openai({ provider: 'mistral' })],
  ['모르는 CLI', () => ({ ...defaults, connection: 'cli', cli: { ...defaults.cli, preset: 'toString' } })],
  ['모르는 초안 방식', () => openai({ draftMode: '' })],
  ['모르는 API 형식', () => openai({ openaiApi: 'Chat' })],
  ['모르는 화면 크기', () => openai({ defaultViewport: 'tablet' })],
];

/** 케이스 n개. cached개까지는 지금 내용의 캐시가 있다. */
function site(n: number, cached = 0) {
  const map = { site: 'a', base: 'http://a/', pages: [], api: [] };
  const id = service.store.upsertScan({ title: 'a', origin: 'http://a', finalUrl: 'http://a/', favicon: null, map, stats: { pages: 1, duplicatesSkipped: 0, failed: [], mapChars: 1 } } satisfies CrawlResult, 'http://a/');
  for (let i = 1; i <= n; i++) service.store.addCase(id, null, `${i}번`);
  const cases = service.store.casesForRun(id, null);
  const steps = [{ action: 'goto', intent: '진입', relativePath: '/' }, { action: 'assert_text_visible', intent: '확인', value: 'x' }] as CachedStep[];
  for (const c of cases.slice(0, cached)) service.store.saveCache(c.id, 'pc', { version: 1, specHash: specHash(c), steps });
  return { id, run: (forceAi = false) => service.startRun(id, service.store.defaultEnv(id)!.id, cases.map((c) => c.id), ['pc'], false, forceAi) };
}
const finished = (runId: number) => vi.waitFor(() => expect(service.store.getRun(runId).status).toBe('done'));
const expectNoAi = () => {
  expect(createProvider).not.toHaveBeenCalled();
  expect(LocalCliProvider).not.toHaveBeenCalled();
  expect(complete).not.toHaveBeenCalled();
};

describe('저장된 설정이 손상된 동안', () => {
  it.each(BROKEN)('%s: 앱은 열리지만 키를 읽거나 AI 연결을 만들지 않는다', async (_name, value) => {
    const s = site(1);
    put(value());
    expect(service.getState()).toMatchObject({ llm: { problem: '설정 확인 필요' }, sites: [{ id: s.id }], hasKey: { openai: true } });
    await expect(service.testProvider()).rejects.toThrow(DAMAGED);
    await expect(service.generateDraft(s.id)).rejects.toThrow(DAMAGED);
    await expect(s.run()).rejects.toThrow(DAMAGED);
    await expect(service.startBatch()).rejects.toThrow(DAMAGED);
    expect(service.store.listRuns()).toEqual([]);
    expectNoAi();
    expect(decrypt).not.toHaveBeenCalled();
    expect(resolveCli).not.toHaveBeenCalled();
  });

  it('캐시 실행은 AI 연결 없이 계속하고, 캐시 없는 케이스만 오류로 남긴다', async () => {
    const s = site(2, 1);
    put('{깨짐');
    const { runId } = await s.run();
    await finished(runId);
    expect(service.store.getRun(runId).results.map((r) => r.status)).toEqual(['passed', 'error']);
    expect(service.store.getResult(service.store.getRun(runId).results[1]!.id).summary).toMatch(DAMAGED);
    // 자가복구가 켜져 있어도(기본값) 연결을 넘기지 않는다.
    expect(vi.mocked(runCase).mock.calls.map(([o]) => [!!o.cache, o.provider, o.selfHealingEnabled])).toEqual([[true, undefined, true]]);
    expectNoAi();
  });
  it('캐시가 있어도 AI로 실행하라고 하면 시작하지 않는다', async () => {
    const s = site(1, 1);
    put('{깨짐');
    await expect(s.run(true)).rejects.toThrow(DAMAGED);
    expectNoAi();
  });
});

describe('손상된 설정을 다시 저장', () => {
  it.each(BROKEN)('%s: 새 주소가 비어 있어도 openai 키를 지우고 정상으로 돌아온다', async (_name, value) => {
    put(value());
    expect(await service.saveSettings({ ...defaults, provider: 'openai' })).toEqual({ keyClearReason: 'damaged' });
    expect(service.getState()).toMatchObject({ hasKey: { openai: false, anthropic: true }, llm: { label: 'API (OpenAI 호환)', problem: 'API Key 필요' } });
    expect(readFileSync(join(dir, 'secrets.json'), 'utf8')).not.toContain('openai');
    await service.setApiKey('openai', 'new-key');
    await service.testProvider();
    expect(vi.mocked(createProvider).mock.calls.map(([c]) => c)).toEqual([expect.objectContaining({ provider: 'openai', apiKey: 'new-key' })]);
    expect(await service.saveSettings({ ...defaults, provider: 'openai' })).toEqual({ keyClearReason: null });
  });
  it('이전과 같은 호환 서버 주소를 넣어도 지우고, 지울 키가 없으면 알리지 않는다', async () => {
    put('{깨짐');
    expect(await service.saveSettings(openai())).toEqual({ keyClearReason: 'damaged' });
    put('{깨짐');
    expect(await service.saveSettings(openai())).toEqual({ keyClearReason: null });
  });
  it('손상과 주소 변경이 겹치면 이유는 손상이다', async () => {
    put(openai({ provider: 'mistral' }));
    expect(await service.saveSettings(openai({ openaiBaseUrl: 'https://other.example/v1' }))).toEqual({ keyClearReason: 'damaged' });
  });
  it('새 openai 키를 함께 저장하면 옛 키만 지워진다', async () => {
    put('{깨짐');
    expect(await service.saveSettings(openai())).toEqual({ keyClearReason: 'damaged' });
    await service.setApiKey('openai', 'new-key');
    await service.testProvider();
    expect(createProvider).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'new-key', baseUrl: COMPAT }));
    expect(service.getState().hasKey).toMatchObject({ openai: true, anthropic: true });
  });
  it('다른 제공자의 키를 함께 저장해도 지운 이유를 알리고, 그 키는 남는다', async () => {
    put('{깨짐');
    expect(await service.saveSettings(defaults)).toEqual({ keyClearReason: 'damaged' });
    await service.setApiKey('anthropic', 'new-anthropic');
    await service.testProvider();
    expect(createProvider).toHaveBeenCalledWith(expect.objectContaining({ provider: 'anthropic', apiKey: 'new-anthropic' }));
    expect(service.getState().hasKey.openai).toBe(false);
  });
  it('CLI로 저장하면 다시 CLI로 연결한다', async () => {
    put({ ...defaults, connection: 1 });
    await service.saveSettings({ ...defaults, connection: 'cli' });
    await service.testProvider();
    expect(LocalCliProvider).toHaveBeenCalledOnce();
    expect(createProvider).not.toHaveBeenCalled();
  });
  it('키를 먼저 지우고 설정을 저장한다. 키를 지우지 못하면 손상된 상태로 남아 AI를 부르지 않는다', async () => {
    put('{깨짐');
    const keyAtSave: boolean[] = [];
    const save = vi.spyOn(service.store, 'saveSettings').mockImplementation(() => { keyAtSave.push(service.getState().hasKey.openai); });
    await service.saveSettings(defaults);
    expect(keyAtSave).toEqual([false]);
    save.mockClear();
    await service.setApiKey('openai', KEY);
    rmSync(join(dir, 'secrets.json'));
    // 같은 이름의 폴더가 있으면 파일을 바꿔치울 수 없다.
    mkdirSync(join(dir, 'secrets.json'));
    writeFileSync(join(dir, 'secrets.json', 'x'), '');
    await expect(service.saveSettings(defaults)).rejects.toThrow();
    expect(save).not.toHaveBeenCalled();
    await expect(service.testProvider()).rejects.toThrow(DAMAGED);
  });
});

describe('손상이 아닌 설정', () => {
  it('저장한 적이 없는 첫 실행은 기본 연결을 쓰고, 저장해도 키를 지우지 않는다', async () => {
    expect(service.getState().llm).toEqual({ label: 'API (Claude)', problem: null });
    await service.testProvider();
    expect(createProvider).toHaveBeenCalledWith(expect.objectContaining({ provider: 'anthropic', apiKey: 'anthropic-key' }));
    expect(await service.saveSettings(defaults)).toEqual({ keyClearReason: null });
  });
  it.each([
    ['항목이 빠진 이전 설정', () => { const { connection, cli, selfHealingEnabled, ...old } = openai(); return old; }],
    ['안쪽 항목이 빠진 설정', () => openai({ cli: { preset: 'codex' }, models: { openai: defaults.models.openai } })],
    ['모르는 항목이 있는 설정', () => openai({ later: { a: 1 } })],
  ])('%s은 그대로 쓴다', async (_name, value) => {
    put(value());
    expect(service.getState().llm.problem).toBeNull();
    await service.testProvider();
    expect(createProvider).toHaveBeenCalledWith(expect.objectContaining({ provider: 'openai', apiKey: KEY, baseUrl: COMPAT }));
    expect(await service.saveSettings(openai({ maxSteps: 3 }))).toEqual({ keyClearReason: null });
    expect(service.getState().hasKey.openai).toBe(true);
  });
  it.each(['주소 아님', 'http://', '/v1'])('주소로 읽을 수 없는 %j가 저장되어 있어도 키를 지우고 저장된다', async (openaiBaseUrl) => {
    put(openai({ openaiBaseUrl }));
    expect(await service.saveSettings({ ...defaults, provider: 'openai' })).toEqual({ keyClearReason: 'damaged' });
    expect(service.store.getSettings().openaiBaseUrl).toBe('');
    expect(service.getState().hasKey.openai).toBe(false);
  });
  it('API 서버가 바뀌면 키를 지우고 이유를 알린다. 경로만 바뀌거나 지울 키가 없으면 알리지 않는다', async () => {
    await service.saveSettings(openai());
    await service.setApiKey('openai', KEY);
    expect(await service.saveSettings(openai({ openaiBaseUrl: 'https://compat.example/v2' }))).toEqual({ keyClearReason: null });
    expect(await service.saveSettings(openai({ openaiBaseUrl: 'https://other.example/v1' }))).toEqual({ keyClearReason: 'host_changed' });
    expect(service.getState().hasKey.openai).toBe(false);
    expect(await service.saveSettings(openai())).toEqual({ keyClearReason: null });
  });
});

describe('예상 오류', () => {
  const rule = { kind: 'http', status: 403, pattern: '/api/admin', required: true } as const;
  const denied = { kind: 'http', stepIndex: 1, message: '[403] GET http://a/api/admin', url: 'http://a/api/admin', method: 'GET', status: 403, firstParty: true } as const;
  const rules = (siteId: number) => service.store.getSite(siteId).suites[0]!.cases.map((c) => c.expectedErrors);
  const text = { title: '1번', steps: '', expected: '', path: '' };
  const caseId = (siteId: number) => service.store.casesForRun(siteId, null)[0]!.id;

  it('캐시 실행과 AI 실행에 시작할 때의 규칙과 설정을 똑같이 넘긴다', async () => {
    const s = site(1, 1);
    service.store.updateCase(caseId(s.id), { ...text, expectedErrors: [rule] });
    await service.saveSettings({ ...defaults, failOn4xx: false, failOnConsoleError: true });
    for (const forceAi of [false, true]) await finished((await s.run(forceAi)).runId);
    expect(vi.mocked(runCase).mock.calls.map(([o]) => [!!o.cache, o.failOnHardErrors, o.failOn4xx, o.failOnConsoleError, o.expectedErrors])).toEqual([true, false].map((cached) => [cached, true, false, true, [rule]]));
  });
  it('실행 중에 규칙이나 설정을 바꿔도 이미 시작한 실행은 시작할 때의 것을 쓴다', async () => {
    const s = site(2, 2);
    const ids = service.store.casesForRun(s.id, null).map((c) => c.id);
    vi.mocked(runCase).mockImplementationOnce(async () => {
      service.store.updateCase(ids[1]!, { ...text, expectedErrors: [rule] });
      await service.saveSettings({ ...defaults, failOn4xx: false });
      return passed;
    });
    await finished((await s.run()).runId);
    expect(vi.mocked(runCase).mock.calls.map(([o]) => [o.failOn4xx, o.expectedErrors])).toEqual([[true, []], [true, []]]);
  });
  it('규칙이 손상된 케이스는 실행하지 않고 오류로 끝내며, 나머지는 실행한다', async () => {
    const s = site(2, 2);
    const db = new Database(join(dir, 'qa-pilot.sqlite'));
    try { db.prepare("UPDATE test_cases SET expected_errors_json = '{깨짐' WHERE id = ?").run(caseId(s.id)); } finally { db.close(); }
    await service.saveSettings({ ...defaults, selfHealingEnabled: false });
    const { runId } = await s.run();
    await finished(runId);
    const { results } = service.store.getRun(runId);
    expect(results.map((r) => r.status)).toEqual(['error', 'passed']);
    expect(service.store.getResult(results[0]!.id).summary).toMatch(/예상 오류 규칙이 손상되어 실행하지 않았습니다/);
    expect(runCase).toHaveBeenCalledOnce();
    expectNoAi();
  });
  it('실행 중에는 리포트에서 추가할 수 없고, 끝난 뒤에는 추가된다', async () => {
    const s = site(1, 1);
    let during: unknown;
    vi.mocked(runCase).mockImplementationOnce(async () => {
      try { service.addExpectedError(1, 0); } catch (e) { during = (e as Error).message; }
      return { ...passed, status: 'failed', diagnostics: [denied] };
    });
    const { runId } = await s.run();
    await finished(runId);
    expect(during).toMatch(/실행 중에는/);
    const id = service.store.getRun(runId).results[0]!.id;
    await vi.waitFor(() => service.addExpectedError(id, 0));
    expect(rules(s.id)).toEqual([[{ kind: 'http', status: 403, pattern: '/api/admin' }]]);
  });
  it.each([['예상 오류', '- 예상 오류: HTTP 200 /x'], ['세션', '- 세션: "끝이 없음']])('읽지 못한 %s 줄이 있으면 이유를 알리고 아무것도 가져오지 않는다', async (_name, line) => {
    const s = site(1);
    const file = join(dir, 'qa-spec.md');
    writeFileSync(file, `## 새 그룹\n- TC-90: 새 케이스\n  ${line}\n`);
    await expect(service.importSpec(s.id, file)).rejects.toThrow(/^체크리스트 형식을 읽지 못해 가져오지 않았습니다\. 3번째 줄/);
    expect(service.store.getSite(s.id).suites).toHaveLength(1);
  });
});
