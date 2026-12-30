import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateChecklist, runCase, specHash, type CaseRunResult } from '@qa-pilot/core';
import { Service } from '../src/main/service';

vi.mock('electron', () => ({ safeStorage: {
  isAsyncEncryptionAvailable: async () => true, encryptStringAsync: async (s: string) => Buffer.from(`v10${s}`),
  decryptStringAsync: async (b: Buffer) => ({ result: b.toString().slice(3) }),
} }));
const disk = vi.hoisted(() => ({ fail: null as null | ((from: string) => boolean) }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, renameSync: (from: string, to: string) => { if (disk.fail?.(from)) throw Object.assign(new Error('x'), { code: 'EBUSY' }); fs.renameSync(from, to); } };
});
vi.mock('@qa-pilot/core', async (original) => ({
  ...(await original<typeof import('@qa-pilot/core')>()),
  launchBrowser: vi.fn(async () => ({ close: async () => {} })), runCase: vi.fn(), generateChecklist: vi.fn(async () => ({ suites: [] })), createProvider: vi.fn(() => ({ model: 'mock' })), disposeLocalCli: vi.fn(async () => {}),
}));

const fixtures = join(import.meta.dirname, '../../../fixtures');
const state = { cookies: [{ name: 'sid', value: 'fake', domain: 'a', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' as const }], origins: [] };
const enc = (savedAt = 1000) => JSON.stringify({ version: 1, cipher: 'safeStorage', savedAt, data: Buffer.from(`v10${JSON.stringify(state)}`).toString('base64') });
const steps = JSON.stringify([{ action: 'goto', intent: '진입', relativePath: '/' }, { action: 'assert_text_visible', intent: '확인', value: 'x' }]);
const spec = (title: string) => specHash({ title, steps: '', expected: '', path: '' });

let dir: string;
let service: Service | undefined;
const db = <T>(f: (d: Database.Database) => T): T => { const d = new Database(join(dir, 'qa-pilot.sqlite')); try { return f(d); } finally { d.close(); } };
const put = (path: string, text: string) => { const f = join(dir, 'sessions', path); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); };
const open = () => (service = new Service(dir, '0', () => {}, 'github-light'));
const close = async () => { await service?.dispose(); service = undefined; };

/** B-6까지 쓰던 사람의 데이터. 사이트 1은 환경 셋, 2는 세션 없음, 3은 지운 실행과 폴더가 남은 것 */
function seed() {
  db((d) => {
    for (const f of ['v0.1', 'v0.2-a1', 'v0.2-a2', 'v0.2-a3', 'v0.2-b5']) d.exec(readFileSync(join(fixtures, `${f}-schema.sql`), 'utf8'));
    d.pragma('foreign_keys = ON');
    d.exec(`
      INSERT INTO sites (id, name, last_env_id, created_at) VALUES (1, '쇼핑몰', 12, 1), (2, '블로그', NULL, 2), (3, '사내', NULL, 3);
      INSERT INTO site_environments VALUES (11, 1, 'local', 'https://prod-like.example/', 'prod-like.example'), (12, 1, 'staging', 'https://shop.example/', 'shop.example'), (13, 1, 'prod', 'http://localhost:3000/', 'localhost:3000'),
        (21, 2, 'local', 'http://blog/', 'blog'), (31, 3, 'staging', 'http://in/', 'in'), (32, 3, 'prod', 'http://in2/', 'in2');
      INSERT INTO test_suites VALUES (1, 1, 's', 1), (2, 2, 's', 1);
      INSERT INTO test_cases (id, suite_id, code, title, sort, expected_errors_json) VALUES (1, 1, 'TC-01', '첫', 1, '[{"kind":"http","status":403}]'), (2, 1, 'TC-02', '둘', 2, '[]'), (3, 2, 'TC-01', '글', 1, '[]');
      INSERT INTO test_runs VALUES (1, 1, 'local', 'https://prod-like.example/', 0, 'm', 'done', 1000, 2000), (2, 1, 'staging', 'https://shop.example/', 0, 'm', 'done', 3000, 4000), (3, 2, 'local', 'http://blog/', 0, 'm', 'cancelled', 5000, 6000);
      INSERT INTO app_settings VALUES ('settings', '{"maxSteps":7}'), ('theme', 'monokai');`);
    const result = d.prepare(`INSERT INTO run_results (id, run_id, case_id, case_code, case_title, viewport, status, summary, spec_hash, expected_errors_json, heals_json, started_at) VALUES (?, ?, ?, 'TC-01', 't', 'pc', 'passed', '요약', ?, ?, ?, 1000)`);
    result.run(1, 1, 1, spec('첫'), '[{"kind":"http","status":403}]', JSON.stringify([{ stepIndex: 2, intent: 'x', beforeText: '전', afterText: '후' }]));
    result.run(2, 2, 2, spec('둘'), '[]', null);
    result.run(3, 3, 3, spec('글'), null, null);
    result.run(4, 3, null, null, null, null);
    const cache = d.prepare(`INSERT INTO cached_steps VALUES (?, 'pc', 1, ?, ?, 1)`);
    cache.run(1, spec('첫'), steps); cache.run(2, spec('둘'), steps); cache.run(3, spec('글'), steps);
    d.prepare(`INSERT INTO pending_heals VALUES (1, 'pc', 1, 1, ?, ?, ?, 1)`).run(spec('첫'), JSON.stringify(JSON.parse(steps)), steps.replace('"x"', '"y"'));
  });
  put('1/local/storageState.enc', enc());
  put('1/prod/storageState.enc', '손상');
  put('3/staging/storageState.json.tmp', '{"cook');
  mkdirSync(join(dir, 'sessions/3/prod/storageState.enc'), { recursive: true }); // 읽을 수 없는 파일
  put('99/local/storageState.enc', enc()); // 등록되지 않은 사이트
  mkdirSync(join(dir, 'runs/70/1'), { recursive: true });
}
const TABLES = ['sites', 'test_suites', 'test_cases', 'test_runs', 'run_results', 'cached_steps', 'pending_heals', 'app_settings'];
const OLD_COLUMNS = () => db((d) => Object.fromEntries(TABLES.map((t) => [t, (d.pragma(`table_info(${t})`) as { name: string }[]).map((c) => c.name).filter((c) => c !== 'env_kind')])));
const rows = (columns: Record<string, string[]>) => db((d) => Object.fromEntries(TABLES.map((t) => [t, d.prepare(`SELECT ${columns[t]!.join(', ')} FROM ${t} ${t === 'app_settings' ? "WHERE key <> 'sessionsSince'" : ''} ORDER BY 1`).all()])));
const version = () => db((d) => d.pragma('user_version', { simple: true }));
const KEY = { siteId: 1, envKey: 'local', profileKey: 'default' };
const view = (siteId: number) => service!.store.getSite(siteId);

beforeEach(() => {
  vi.clearAllMocks();
  disk.fail = null;
  dir = mkdtempSync(join(tmpdir(), 'qa-pilot-v6-'));
  writeFileSync(join(dir, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: 'x' } }));
  seed();
});
afterEach(async () => { await close(); rmSync(dir, { recursive: true, force: true }); });

describe('v5에서 v6으로', () => {
  it('모든 표의 행과 이전 값이 그대로이고, 외래 키가 끊기지 않는다', async () => {
    const columns = OLD_COLUMNS();
    const before = rows(columns);
    expect(version()).toBe(5);
    open();
    await close();
    expect(version()).toBe(7);
    expect(rows(columns)).toEqual(before);
    expect(db((d) => d.pragma('foreign_key_check'))).toEqual([]);
    expect(db((d) => d.prepare('SELECT id, site_id, env_key, name, base_url, host, production, session_key, sort FROM site_environments ORDER BY id').raw().all())).toEqual([
      [11, 1, 'local', 'Local', 'https://prod-like.example/', 'prod-like.example', 0, 'default', 2], [12, 1, 'staging', 'Staging', 'https://shop.example/', 'shop.example', 0, 'none', 1], [13, 1, 'prod', 'Prod', 'http://localhost:3000/', 'localhost:3000', 1, 'default', 0],
      [21, 2, 'local', 'Local', 'http://blog/', 'blog', 0, 'none', 2], [31, 3, 'staging', 'Staging', 'http://in/', 'in', 0, 'none', 1], [32, 3, 'prod', 'Prod', 'http://in2/', 'in2', 1, 'default', 0],
    ]);
    expect(db((d) => d.prepare('SELECT site_id, profile_key, name FROM session_profiles ORDER BY 1').raw().all())).toEqual([[1, 'default', '기본 세션'], [3, 'default', '기본 세션']]);
    expect(db((d) => d.prepare('SELECT env_key, env_name FROM test_runs ORDER BY id').raw().all())).toEqual([['local', 'Local'], ['staging', 'Staging'], ['local', 'Local']]);
    // 세션을 쓰던 환경의 과거 결과만 그 세션과 이어지고, 어떤 세션이었는지는 기록이 없다.
    expect(db((d) => d.prepare('SELECT session_key, session_name FROM run_results ORDER BY id').raw().all())).toEqual([['default', null], ['none', null], ['none', null], ['none', null]]);
  });
  it('설정, 테마, 캐시, 예상 오류를 그대로 읽고, 기다리던 복구 제안을 수락할 수 있다', () => {
    const { store } = open();
    expect([store.getSettings().maxSteps, store.getSettings().sessionDays, store.getTheme()]).toEqual([7, '7', 'monokai']);
    expect(view(1).suites[0]!.cases.map((c) => [c.expectedErrors.length, c.caches[0]!.ready, c.session.kind])).toEqual([[1, true, 'current'], [0, true, 'current']]);
    store.acceptHeal(1, 'pc', 1);
    expect(store.pendingHeals()).toEqual([]);
  });
  it('첫 실행이 이전 결과와 비교되고, 과거 결과에는 세션 기록이 없다고 남는다', async () => {
    vi.mocked(runCase).mockResolvedValue({ status: 'failed', summary: '', steps: [], diagnostics: [], durationMs: 1, usage: { inputTokens: 0, outputTokens: 0, llmCalls: 0 }, executionMode: 'cached' } satisfies CaseRunResult);
    const s = open();
    for (const [envId, caseId, base] of [[11, 1, 1], [12, 2, 2]] as const) {
      const { runId } = await s.startRun(1, envId, [caseId], ['pc'], false, false);
      await vi.waitFor(() => { expect(s.store.getRun(runId).status).toBe('done'); expect(s.getState().run).toBeNull(); });
      const result = s.store.getRun(runId).results[0]!;
      expect(s.store.getComparison(result.id, null)).toMatchObject({ baseline: { resultId: base }, changes: { [result.id]: 'new_failure' } });
    }
    expect(vi.mocked(runCase).mock.calls.map(([o]) => o.storageState)).toEqual([state, undefined]);
    expect(s.store.getResult(1).session).toEqual({ key: 'default', name: null, memo: null });
  });
  it('AI에 알리는 환경, 운영 표시, 정렬, 기본 환경, 내보내기 주소가 이전과 같다', async () => {
    vi.mocked(runCase).mockResolvedValue({ status: 'passed', summary: '', steps: [], diagnostics: [], durationMs: 1, usage: { inputTokens: 0, outputTokens: 0, llmCalls: 0 }, executionMode: 'cached' });
    db((d) => d.prepare('UPDATE sites SET scan_json = ? WHERE id = 1').run(JSON.stringify({ map: { site: '', base: '', pages: [], api: [] }, stats: { pages: 1, duplicatesSkipped: 0, failed: [], mapChars: 1 } })));
    rmSync(join(dir, 'sessions/1/prod'), { recursive: true });
    const s = open();
    expect(view(1).envs.map((e) => [e.name, e.production])).toEqual([['Prod', true], ['Staging', false], ['Local', false]]);
    expect([view(1).lastEnvId, view(3).lastEnvId, s.store.exportSpec(1).url]).toEqual([12, 32, 'http://localhost:3000/']);
    await s.setApiKey('anthropic', 'k');
    // 주소만 보면 반대로 판단할 환경들이다.
    for (const [envId, kind] of [[11, 'local'], [12, 'staging'], [13, 'prod']] as const) {
      const { runId } = await s.startRun(1, envId, [2], ['pc'], false, false);
      await vi.waitFor(() => { expect(s.store.getRun(runId).status).toBe('done'); expect(s.getState().run).toBeNull(); });
      await s.generateDraft(1);
      expect([vi.mocked(runCase).mock.lastCall![0].env, vi.mocked(generateChecklist).mock.lastCall![2]!.env]).toEqual([kind, kind]);
    }
  });
  it('지운 사이트와 실행의 폴더가 남아 있어도 새것이 그 번호를 받지 않는다', () => {
    const { store } = open();
    const id = store.createSite('새', [{ name: 'QA', url: 'http://new/', production: false }]);
    expect(id).toBe(100);
    expect(store.createRun(store.defaultEnv(id)!, false, 'm')).toBe(71);
    store.deleteSite(id);
    const next = store.createSite('또', [{ name: 'QA', url: 'http://new/', production: false }]);
    expect([next, store.createRun(store.defaultEnv(next)!, false, 'm')]).toEqual([101, 72]);
  });
  it('이전에 로그인한 세션의 기한은 옮긴 때부터 세고, 로그인 시각은 그대로 보인다', async () => {
    const before = Date.now();
    const s = open();
    await s.checkSessions();
    const [session] = view(1).envs.find((e) => e.name === 'Local')!.sessions;
    expect(session).toMatchObject({ status: 'ready', at: 1000 });
    expect(session!.expiresAt).toBeGreaterThanOrEqual(before + 7 * 86_400_000);
  });
});

describe('도중에 멈춤', () => {
  it('DB를 옮기다 실패하면 v5 그대로이고 세션 파일도 건드리지 않는다. 고치면 다시 된다', async () => {
    db((d) => d.exec('CREATE TABLE session_profiles (x)'));
    const dump = () => db((d) => (d.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all() as { name: string; sql: string | null }[]).map((t) => [t, t.sql?.startsWith('CREATE TABLE') ? d.prepare(`SELECT * FROM ${t.name}`).all() : null]));
    const files = () => readdirSync(join(dir, 'sessions'), { recursive: true }).sort();
    const before = [dump(), files()];
    expect(open).toThrow(/session_profiles/);
    expect(version()).toBe(5);
    expect([dump(), files()]).toEqual(before);
    db((d) => d.exec('DROP TABLE session_profiles'));
    open();
    expect(view(1).envs).toHaveLength(3);
  });
  it('DB만 옮기고 꺼졌으면 다음 기동이 파일을 옮긴다. 손상되거나 읽을 수 없는 세션도 그 상태 그대로다', async () => {
    open();
    await close();
    expect(existsSync(join(dir, 'sessions/1/local/storageState.enc'))).toBe(true);
    const s = open();
    await s.migrateSessions();
    await s.checkSessions();
    expect(readFileSync(join(dir, 'sessions/1/local/default/storageState.enc'), 'utf8')).toBe(enc());
    expect(readFileSync(join(dir, 'sessions/1/prod/default/storageState.enc'), 'utf8')).toBe('손상');
    expect(existsSync(join(dir, 'sessions/1/local/storageState.enc'))).toBe(false);
    const statuses = (id: number) => Object.fromEntries(view(id).envs.map((e) => [e.name, e.sessions[0]?.status]));
    expect([statuses(1), statuses(2), statuses(3)]).toEqual([{ Prod: 'damaged', Staging: 'none', Local: 'ready' }, { Local: undefined }, { Prod: 'unavailable', Staging: 'none' }]);
  });
  it('파일을 일부만 옮기고 꺼져도 다음 기동에서 이어진다', async () => {
    disk.fail = (from) => from.includes(join('1', 'local'));
    const s = open();
    await s.migrateSessions();
    expect(view(1).envs.find((e) => e.name === 'Local')!.sessions[0]).toMatchObject({ status: 'unavailable', note: expect.stringMatching(/새 위치로 옮기지 못했습니다\(EBUSY\)/) });
    await expect(s.startRun(1, 11, [1], ['pc'], false, false)).rejects.toThrow(/옮기지 못했습니다/);
    expect(existsSync(join(dir, 'sessions/1/prod/default/storageState.enc'))).toBe(true);
    await close();
    disk.fail = null;
    await open().migrateSessions();
    expect(view(1).envs.find((e) => e.name === 'Local')!.sessions[0]).toMatchObject({ status: 'ready', at: 1000 });
  });
  it('파일만 새 위치에 있고 DB가 v5여도(백업을 되살림) 같은 세션을 고른다', () => {
    rmSync(join(dir, 'sessions/1/local'), { recursive: true });
    put('1/local/default/storageState.enc', enc());
    open();
    expect(view(1).envs.find((e) => e.name === 'Local')!.sessionKey).toBe('default');
  });
  it('이전 버전은 새 DB를 열지 않으므로 데이터를 바꾸지 않는다', async () => {
    open();
    await close();
    // 이전 버전이 아는 스키마는 더 적다. 같은 검사가 더 새로운 버전에서도 동작하는지 본다.
    db((d) => d.pragma('user_version = 8'));
    expect(open).toThrow(/더 새로운 버전의 QA Pilot/);
    expect(existsSync(join(dir, 'sessions', String(KEY.siteId), 'local/storageState.enc'))).toBe(true);
  });
});
