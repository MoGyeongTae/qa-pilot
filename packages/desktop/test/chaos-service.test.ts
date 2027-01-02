import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { launchBrowser, parseChaosConfig, runCase, specHash, type CachedStep, type CaseRunResult, type ResolvedChaos } from '@qa-pilot/core';
import type { RunProgress } from '../src/shared/api';
import { Service } from '../src/main/service';

vi.mock('electron', () => ({ safeStorage: { isAsyncEncryptionAvailable: async () => true, encryptStringAsync: async (s: string) => Buffer.from(`enc:${s}`), decryptStringAsync: async (b: Buffer) => ({ result: b.toString().replace('enc:', '') }) } }));
const provider = vi.hoisted(() => ({ model: 'mock', complete: vi.fn() }));
const createProvider = vi.hoisted(() => vi.fn());
vi.mock('@qa-pilot/core', async (original) => ({
  ...(await original<typeof import('@qa-pilot/core')>()),
  createProvider, disposeLocalCli: vi.fn(async () => {}), launchBrowser: vi.fn(async () => ({ close: async () => {} })), runCase: vi.fn(),
}));

const BLOCKED = '운영 환경에서는 엣지케이스 공격을 실행할 수 없습니다';
const DELAY: ResolvedChaos = { mode: 'api_delay', delayMs: 3000, target: 'all_api' };
const passed: CaseRunResult = { status: 'passed', summary: '', steps: [], diagnostics: [], durationMs: 1, usage: { inputTokens: 0, outputTokens: 0, llmCalls: 0 }, executionMode: 'cached' };
let dir: string;
let service: Service;
let progress: RunProgress[];
beforeEach(async () => {
  vi.clearAllMocks();
  createProvider.mockReturnValue(provider);
  vi.mocked(runCase).mockResolvedValue(passed);
  progress = [];
  dir = mkdtempSync(join(tmpdir(), 'qa-pilot-chaos-service-'));
  service = new Service(dir, '0', (name, p) => { if (name === 'run' && !('finished' in (p as object))) progress.push(p as RunProgress); }, 'github-light');
});
afterEach(async () => { await service.dispose(); rmSync(dir, { recursive: true, force: true }); });
const raw = (sql: string) => { const d = new Database(join(dir, 'qa-pilot.sqlite')); try { d.exec(sql); } finally { d.close(); } };

/** 케이스 n개. cached개까지는 캐시가 있다. */
function site(n: number, cached: number, envs = [{ name: 'QA', url: 'http://qa.test/', production: false }]) {
  const id = service.store.createSite('s', envs);
  for (let i = 1; i <= n; i++) service.store.addCase(id, null, `${i}번`);
  const cases = service.store.casesForRun(id, null);
  const steps = [{ action: 'goto', intent: '진입', relativePath: '/' }, { action: 'assert_text_visible', intent: '확인', value: 'x' }] as CachedStep[];
  for (const c of cases.slice(0, cached)) service.store.saveCache(c.id, 'pc', { version: 1, specHash: specHash(c), steps });
  const env = (i = 0) => service.store.getSite(id).envs[i]!.id;
  return { id, cases, env, attack: (i = 0, chaos = DELAY) => service.startChaos(id, env(i), cases.map((c) => c.id), ['pc'], false, chaos) };
}
const finished = (runId: number) => vi.waitFor(() => expect(service.store.getRun(runId).status).toBe('done'));
const expectNothingRan = () => { expect(service.store.listRuns()).toEqual([]); expect(runCase).not.toHaveBeenCalled(); expect(createProvider).not.toHaveBeenCalled(); };

describe('운영 환경', () => {
  it('운영, 모르는 운영 값, 스킴만 다르거나 같은 호스트를 운영으로 등록한 환경을 모두 막고 아무것도 기록하지 않는다', async () => {
    const s = site(1, 1, [{ name: 'Prod', url: 'https://a.test/', production: true }, { name: '별칭', url: 'https://www.a.test/qa', production: false }, { name: 'QA', url: 'http://qa.test/', production: false }, { name: 'http', url: 'http://a.test/', production: false }]);
    await expect(s.attack(0)).rejects.toThrow(BLOCKED);
    await expect(s.attack(1)).rejects.toThrow(BLOCKED);
    await expect(s.attack(3)).rejects.toThrow(BLOCKED);
    raw("UPDATE site_environments SET production = 7 WHERE name = 'QA'");
    await expect(s.attack(2)).rejects.toThrow(BLOCKED);
    expectNothingRan();
  });
  it.each([['운영으로 바뀌면', "UPDATE site_environments SET production = 1", BLOCKED], ['주소가 바뀌면', "UPDATE site_environments SET base_url = 'http://other.test/'", '주소가 바뀌어']])('연결을 확인하는 동안 %s 시작하지 않는다', async (_name, sql, message) => {
    const s = site(1, 0);
    await service.setApiKey('anthropic', 'k');
    createProvider.mockImplementation(() => { raw(sql); return provider; });
    await expect(s.attack()).rejects.toThrow(message);
    expect(service.store.listRuns()).toEqual([]);
    expect(runCase).not.toHaveBeenCalled();
    createProvider.mockReturnValue(provider);
    raw("UPDATE site_environments SET production = 0");
    await finished((await s.attack()).runId); // 막힌 뒤에도 다음 실행을 시작할 수 있다
  });
  it('다른 사이트의 환경이면 거부한다', async () => {
    const [a, b] = [site(1, 1), site(1, 1, [{ name: 'QA', url: 'http://b.test/', production: false }])];
    await expect(service.startChaos(a.id, b.env(), a.cases.map((c) => c.id), ['pc'], false, DELAY)).rejects.toThrow('속하지 않습니다');
    await expect(service.startChaos(a.id, a.env(), b.cases.map((c) => c.id), ['pc'], false, DELAY)).rejects.toThrow('케이스를 선택');
    expectNothingRan();
  });
});

describe('실행', () => {
  it('캐시가 있으면 AI를 만들지 않고, 자가복구를 끄고, 브라우저를 함께 쓰지 않는다', async () => {
    const s = site(2, 2);
    expect(service.store.getSettings().selfHealingEnabled).toBe(true);
    const lastEnv = service.store.getSite(s.id).lastEnvId;
    const { runId } = await s.attack();
    await finished(runId);
    expect(createProvider).not.toHaveBeenCalled();
    expect(launchBrowser).not.toHaveBeenCalled();
    expect(vi.mocked(runCase).mock.calls.map(([o]) => ({ chaos: o.chaos, production: o.production, heal: o.selfHealingEnabled, cache: !!o.cache, browser: o.browser, provider: o.provider }))).toEqual(Array(2).fill({ chaos: DELAY, production: false, heal: false, cache: true, browser: undefined, provider: undefined }));
    expect(service.store.getRun(runId).chaos).toEqual({ config: DELAY });
    expect(progress.length).toBeGreaterThan(0);
    for (const p of progress) expect(p.chaos).toEqual(DELAY);
    expect(service.store.getSite(s.id).lastEnvId).toBe(lastEnv);
  });
  it('캐시가 없는 케이스만 AI로 실행하고, 통과해도 캐시를 만들지 않는다', async () => {
    const s = site(2, 1);
    await service.setApiKey('anthropic', 'k');
    vi.mocked(runCase).mockImplementation(async (o) => ({ ...passed, executionMode: o.cache ? 'cached' : 'ai', cache: { version: 1, specHash: specHash(o.testCase), steps: [{ action: 'goto', intent: '진입', relativePath: '/' }] as CachedStep[] } }));
    await finished((await s.attack()).runId);
    expect(vi.mocked(runCase).mock.calls.map(([o]) => [!!o.cache, !!o.provider])).toEqual([[true, false], [false, true]]);
    expect(service.store.getCache(s.cases[1]!, 'pc')).toBeNull();
  });
  it('일반 실행에는 공격 설정도 운영 표시도 넘기지 않고, 일괄 실행은 공격이 아니다', async () => {
    const s = site(1, 1);
    await finished((await service.startRun(s.id, s.env(), s.cases.map((c) => c.id), ['pc'], false, false)).runId);
    const { runId } = await service.startBatch();
    await finished(runId);
    for (const [o] of vi.mocked(runCase).mock.calls) { expect(o).not.toHaveProperty('chaos'); expect(o).not.toHaveProperty('production'); expect(o.selfHealingEnabled).toBe(true); }
    expect(service.store.listRuns().map((r) => r.chaos)).toEqual([null, null]);
    expect(progress.map((p) => p.chaos)).toEqual(progress.map(() => null));
  });
  it('예상 오류 규칙이 손상된 케이스도 공격은 실행한다. 공격은 이 규칙을 쓰지 않는다', async () => {
    const s = site(1, 1);
    raw("UPDATE test_cases SET expected_errors_json = '{'");
    const { runId } = await s.attack(0, parseChaosConfig({ mode: 'double_click' }));
    await finished(runId);
    expect(runCase).toHaveBeenCalledOnce();
  });
});
