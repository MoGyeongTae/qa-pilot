import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { crawlSite, generateChecklist, openLoginSession, parseQaSpec, runCase, serializeQaSpec, specHash, type CachedStep, type CaseRunResult, type LoginStorage, type StorageState } from '@qa-pilot/core';
import { currentSession, dropKeys, type EnvInput } from '../src/shared/api';
import { aiEnv, Service } from '../src/main/service';

vi.mock('electron', () => ({ safeStorage: {
  isAsyncEncryptionAvailable: async () => true, encryptStringAsync: async (s: string) => Buffer.from(`v10${Buffer.from(s).toString('hex')}`),
  decryptStringAsync: async (b: Buffer) => ({ result: Buffer.from(b.toString().slice(3), 'hex').toString() }),
} }));
const disk = vi.hoisted(() => ({ fail: null as null | ((path: string) => boolean) }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, rmSync: (path: string, o: object) => { if (disk.fail?.(String(path))) throw Object.assign(new Error(`EBUSY: ${path}`), { code: 'EBUSY' }); fs.rmSync(path, o); } };
});
vi.mock('@qa-pilot/core', async (original) => ({
  ...(await original<typeof import('@qa-pilot/core')>()),
  launchBrowser: vi.fn(async () => ({ close: async () => {} })), runCase: vi.fn(), crawlSite: vi.fn(), generateChecklist: vi.fn(), openLoginSession: vi.fn(), createProvider: vi.fn(() => ({ model: 'mock' })), disposeLocalCli: vi.fn(async () => {}),
}));

const passed: CaseRunResult = { status: 'passed', summary: '', steps: [], diagnostics: [], durationMs: 1, usage: { inputTokens: 0, outputTokens: 0, llmCalls: 0 }, executionMode: 'cached' };
const stateOf = (value: string): StorageState => ({ cookies: [{ name: 'sid', value, domain: 'a', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }], origins: [] });
const text = { title: '', steps: '', expected: '', path: '' };
const DAY = 86_400_000;

let dir: string;
let service: Service;
let events: [string, unknown][];
beforeEach(() => {
  vi.clearAllMocks();
  disk.fail = null;
  vi.mocked(runCase).mockResolvedValue(passed);
  dir = mkdtempSync(join(tmpdir(), 'qa-pilot-profiles-'));
  writeFileSync(join(dir, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: 'x' } }));
  events = [];
  service = new Service(dir, '0', (name, payload) => { events.push([name, payload]); }, 'github-light');
});
afterEach(async () => { vi.useRealTimers(); disk.fail = null; await service.dispose(); rmSync(dir, { recursive: true, force: true }); });

/** 캐시가 있는 케이스 n개를 가진 사이트. 환경은 QA와 운영(KR)이다. */
function site(name = 'a', n = 3) {
  const { siteId } = service.createSite(name, [{ name: 'QA', url: `http://qa.${name}.test/`, production: false }, { name: '운영(KR)', url: `https://www.${name}.test/`, production: true }]);
  for (let i = 1; i <= n; i++) service.store.addCase(siteId, null, `${i}번`);
  const cases = service.store.casesForRun(siteId, null);
  const steps = [{ action: 'goto', intent: '진입', relativePath: '/' }, { action: 'assert_text_visible', intent: '확인', value: 'x' }] as CachedStep[];
  for (const c of cases) service.store.saveCache(c.id, 'pc', { version: 1, specHash: specHash(c), steps });
  const env = (envName = 'QA') => service.store.listEnvs(siteId).find((e) => e.name === envName)!;
  const envs = (): EnvInput[] => service.store.listEnvs(siteId).map((e) => ({ key: e.env_key, name: e.name, url: e.base_url, production: e.production !== 0 }));
  const profile = (label: string, memo = '') => service.saveProfile(siteId, null, label, memo, null).key;
  const use = (i: number, sessionKey: string | null) => service.store.updateCase(cases[i]!.id, { ...text, title: cases[i]!.title, sessionKey });
  const folder = (envKey: string, profileKey: string) => join(dir, 'sessions', String(siteId), envKey, profileKey);
  return {
    siteId, cases, env, envs, profile, use, folder, view: () => service.store.getSite(siteId),
    /** 실제와 같이 로그인 창에서 저장한다. */
    login: (key: string, value: string, envName = 'QA') => login(env(envName).id, key, value),
    save: (list: EnvInput[], confirmed: string[] = []) => service.updateSite(siteId, name, list, confirmed),
    run: async (envName = 'QA') => {
      const { runId } = await service.startRun(siteId, env(envName).id, cases.map((c) => c.id), ['pc'], false, false);
      await done(runId);
      return service.store.getRun(runId);
    },
  };
}
const done = (runId: number) => vi.waitFor(() => { expect(service.store.getRun(runId).status).toBe('done'); expect(service.getState().run).toBeNull(); });
async function login(envId: number, key: string, value: string) {
  vi.mocked(openLoginSession).mockImplementationOnce(async (_url, storage) => {
    await (storage as LoginStorage).save(stateOf(value));
    return { save: async () => {}, cancel: async () => {}, done: Promise.resolve({ saved: true }) };
  });
  await service.startLogin(envId, key);
  await vi.waitFor(() => expect(service.getState().login).toBeNull());
}
const used = () => vi.mocked(runCase).mock.calls.map(([o]) => (o.storageState as StorageState | undefined)?.cookies[0]!.value);
const failure = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message);
const sql = (query: string) => { const db = new Database(join(dir, 'qa-pilot.sqlite')); try { db.exec(query); } finally { db.close(); } };

describe('환경', () => {
  it('이름을 바꾸거나 두 환경의 이름을 맞바꿔도 키, 세션, 운영 표시, 기록이 그대로다', async () => {
    const s = site();
    const key = s.profile('관리자');
    service.selectSession(s.env().id, key);
    await s.login(key, 'qa');
    const first = await s.run();
    const [qa, prod] = s.envs() as [EnvInput, EnvInput];
    expect(await s.save([{ ...qa, name: prod.name }, { ...prod, name: qa.name }])).toEqual({ saved: true });
    await service.checkSessions();
    expect(s.view().envs.map((e) => [e.key, e.name, e.production, e.sessions[0]!.status])).toEqual([[qa.key, '운영(KR)', false, 'ready'], [prod.key, 'QA', true, 'none']]);
    const second = await s.run('운영(KR)');
    expect(used().slice(3)).toEqual(['qa', 'qa', 'qa']);
    expect(service.store.getComparison(second.results[0]!.id, null).baseline?.resultId).toBe(first.results[0]!.id);
    expect([service.store.getRun(first.id).envName, second.envName]).toEqual(['QA', '운영(KR)']);
  });
  it.each([
    ['대소문자', 'qa'], ['앞뒤 공백', ' QA '], ['조합형 한글', '운영(KR)'.normalize('NFD')],
  ])('%s만 다른 이름은 중복으로 보고 아무것도 바꾸지 않는다', async (_name, name) => {
    const s = site();
    const before = s.view();
    await expect(async () => s.save([...s.envs(), { name, url: 'http://new.test/', production: false }])).rejects.toThrow(/이름이 같은 환경/);
    expect(s.view()).toEqual(before);
  });
  it('12개까지 만들 수 있고, 이름은 40자까지다', async () => {
    const list = Array.from({ length: 12 }, (_, i) => ({ name: `${i}`.padEnd(40, '가'), url: `http://h${i}.test/`, production: false }));
    expect(service.store.listEnvs(service.createSite('x', list).siteId)).toHaveLength(12);
    expect(() => service.createSite('y', [...list, list[0]!])).toThrow(/12개까지/);
    expect(() => service.createSite('y', [{ ...list[0]!, name: '가'.repeat(41) }])).toThrow(/40자까지/);
    expect(() => service.createSite('y', [{ ...list[0]!, name: ' ' }])).toThrow(/환경 이름을\(를\) 입력/);
    expect(() => service.createSite('y', [])).toThrow(/하나 이상/);
  });
  it('모르는 키나 같은 키를 두 번 보내면 거절하고, 지운 환경의 키는 다시 나오지 않는다', async () => {
    const s = site();
    const [qa, prod] = s.envs() as [EnvInput, EnvInput];
    await expect(s.save([{ ...qa, key: 'e000000000000' }])).rejects.toThrow(/그사이 삭제된 환경/);
    await expect(async () => s.save([qa, { ...qa, name: '다른 이름' }])).rejects.toThrow(/두 번/);
    await s.save([prod]);
    await s.save([prod, { ...qa, key: undefined } as unknown as EnvInput]);
    expect(s.envs()[1]!.key).not.toBe(qa.key);
    expect(s.envs()[1]!.key).toMatch(/^e[0-9a-z]{12}$/);
  });
  it('환경을 지워도 과거 리포트는 그때의 환경과 세션으로 열린다', async () => {
    const s = site();
    const key = s.profile('관리자', '메모');
    service.selectSession(s.env().id, key);
    await s.login(key, 'v');
    const run = await s.run();
    const [, prod] = s.envs();
    await s.save([prod!], [`${s.env().env_key}/${key}`]);
    await service.deleteProfile(s.siteId, key, 0);
    expect(service.store.getRun(run.id)).toMatchObject({ envName: 'QA', results: [{ session: { key, name: '관리자', memo: '메모' } }, {}, {}] });
    expect(service.store.getResult(run.results[0]!.id).session.name).toBe('관리자');
  });

  describe('주소를 바꾸면', () => {
    const ready = async () => {
      const s = site();
      const keys = [s.profile('관리자'), s.profile('판매자')];
      for (const k of keys) for (const env of ['QA', '운영(KR)']) await s.login(k, `${env}-${k}`, env);
      return { s, keys, change: (url: string) => s.envs().map((e) => (e.name === 'QA' ? { ...e, url } : e)) };
    };
    it.each([['경로만', 'http://qa.a.test/shop'], ['기본 포트를 적음', 'http://qa.a.test:80/'], ['www만', 'http://www.qa.a.test/']])('%s 바뀌면 세션을 둔다', async (_name, url) => {
      const { s, keys, change } = await ready();
      expect(await s.save(change(url))).toEqual({ saved: true });
      expect(readdirSync(s.folder(s.env().env_key, keys[0]!))).toHaveLength(1);
    });
    it.each([['호스트', 'http://qa2.a.test/'], ['포트', 'http://qa.a.test:8080/'], ['스킴', 'https://qa.a.test/']])('%s가 바뀌면 지워질 세션을 먼저 알리고, 확인해야 그 환경의 모든 세션을 지운다', async (_name, url) => {
      const { s, keys, change } = await ready();
      const before = s.view();
      const asked = await s.save(change(url));
      expect(asked).toEqual({ saved: false, drops: [{ envKey: s.env().env_key, envName: 'QA', reason: 'moved', sessions: expect.arrayContaining([{ key: keys[0], name: '관리자', login: true, headers: false }, { key: keys[1], name: '판매자', login: true, headers: false }]) }] });
      expect(s.view()).toEqual(before);
      expect(await s.save(change(url), asked.saved ? [] : dropKeys(asked.drops))).toEqual({ saved: true });
      expect(s.env().base_url).toBe(url);
      expect(keys.map((k) => [existsSync(s.folder(s.env().env_key, k)), existsSync(s.folder(s.env('운영(KR)').env_key, k))])).toEqual([[false, true], [false, true]]);
    });
    it('확인한 뒤 다른 세션이 생겼으면 다시 묻는다', async () => {
      const { s, keys, change } = await ready();
      expect(await s.save(change('http://qa2.a.test/'), [`${s.env().env_key}/${keys[0]}`])).toMatchObject({ saved: false });
      expect(existsSync(s.folder(s.env().env_key, keys[0]!))).toBe(true);
    });
    it('하나라도 지우지 못하면 환경을 바꾸지 않고, 이미 지운 것이 있다고 알린다', async () => {
      const { s, keys, change } = await ready();
      disk.fail = (p) => p.includes(keys[1]!);
      const confirmed = keys.map((k) => `${s.env().env_key}/${k}`);
      const message = await failure(s.save(change('http://qa2.a.test/'), confirmed));
      expect(message).toMatch(/모두 지우지 못했습니다\(EBUSY\)\. 일부는 이미/);
      expect(message).not.toMatch(/[\\/]sessions/);
      expect(s.env().base_url).toBe('http://qa.a.test/');
      disk.fail = null;
      expect(await s.save(change('http://qa2.a.test/'), confirmed)).toEqual({ saved: true });
    });
  });
  it('AI에는 사용자가 지은 이름 대신 종류만 알리고, 값이 손상되면 운영 환경으로 본다', () => {
    const s = site();
    expect([aiEnv(s.env()), aiEnv(s.env('운영(KR)'))]).toEqual(['staging', 'prod']);
    const { siteId } = service.createSite('l', [{ name: '운영', url: 'http://localhost:3000/', production: false }]);
    expect(aiEnv(service.store.listEnvs(siteId)[0]!)).toBe('local');
    sql("UPDATE site_environments SET production = 'x' WHERE name = 'QA'");
    expect([aiEnv(s.env()), s.view().envs[0]!.production]).toEqual(['prod', true]);
  });
});

describe('이름과 메모', () => {
  it.each(['비밀번호: hunter2', 'password=abc123', 'pw 1234abcd', 'Bearer abcdefghijklmnop1234', 'sk-ant-REDACTED', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijk'])('%s은(는) 이름과 메모에 저장하지 않고, 오류에 되풀이하지 않는다', async (value) => {
    const s = site();
    const errors = [
      () => s.profile(value), () => s.profile('관리자', value),
      () => service.createSite('x', [{ name: value, url: 'http://x.test/', production: false }]),
    ].map((f) => { try { f(); return ''; } catch (e) { return (e as Error).message; } });
    for (const e of errors) { expect(e).toMatch(/비밀번호나 토큰으로 보이는/); expect(e).not.toContain(value.split(/[ =]/).at(-1)); }
    expect(service.store.profiles(s.siteId)).toEqual([]);
  });
  it.each(['실결제 주의', '비밀번호 변경 테스트', '토큰 만료 화면 확인', '2026-01-02 발급 계정', 'QA팀 공용 (주 1회 갱신)'])('%s은(는) 저장한다', (memo) => {
    const s = site();
    s.profile('판매자 · 실결제 주의', memo);
    expect(s.view().profiles[0]).toMatchObject({ name: '판매자 · 실결제 주의', memo });
  });
  it('보이지 않는 문자, 긴 메모, 겹치는 이름, 앱이 쓰는 이름을 거절한다', () => {
    const s = site();
    s.profile('Admin', '가'.repeat(80));
    expect(() => s.profile('관리\u202e자')).toThrow(/보이지 않는 문자/);
    expect(() => s.profile('관리자', '가'.repeat(81))).toThrow(/80자까지/);
    expect(() => s.profile('admin')).toThrow(/이름이 같은 세션/);
    expect(() => s.profile('비로그인')).toThrow(/앱이 쓰는 이름/);
    const [p] = service.store.profiles(s.siteId);
    expect(service.saveProfile(s.siteId, p!.profile_key, 'ADMIN', '', null).key).toBe(p!.profile_key);
  });
});

describe('케이스마다 다른 세션', () => {
  it('비로그인, 지정한 세션, 고른 세션을 한 실행에서 쓰고 결과에 남긴다. 같은 세션끼리만 비교한다', async () => {
    const s = site();
    const [seller, admin] = [s.profile('판매자', '실결제 주의'), s.profile('관리자')];
    for (const k of [seller, admin]) await s.login(k, k);
    service.selectSession(s.env().id, admin);
    s.use(0, 'none');
    s.use(1, seller);
    const first = await s.run();
    expect(used()).toEqual([undefined, seller, admin]);
    expect(first.results.map((r) => r.session)).toEqual([{ key: 'none', name: '비로그인', memo: '' }, { key: seller, name: '판매자', memo: '실결제 주의' }, { key: admin, name: '관리자', memo: '' }]);
    s.use(1, null);
    const second = await s.run();
    const bases = second.results.map((r) => { const c = service.store.getComparison(r.id, null); return [c.baseline?.resultId ?? null, c.changes[r.id] ?? null]; });
    expect(bases).toEqual([[first.results[0]!.id, null], [null, 'first'], [first.results[2]!.id, null]]);
    const chosen = service.store.getComparison(second.results[1]!.id, first.id);
    expect([chosen.runs[0]!.hasCase, chosen.changes[second.results[1]!.id]]).toEqual([false, 'no_target']);
  });
  it('하나라도 쓸 수 없으면 실행을 만들지 않고, 환경과 세션과 케이스를 모두 알린다', async () => {
    const s = site('a', 3);
    const [seller, admin] = [s.profile('판매자'), s.profile('관리자')];
    await s.login(admin, 'x');
    writeFileSync(join(s.folder(s.env().env_key, admin), 'storageState.enc'), '손상');
    s.use(0, seller);
    s.use(1, admin);
    s.use(2, admin);
    const message = await failure(s.run());
    expect(message!.split('\n')).toEqual([
      "a: QA 환경의 '판매자' 세션에 로그인이 필요합니다. 로그인하거나 인증 헤더를 등록하거나 다른 세션을 골라 주세요. (TC-01)", expect.stringMatching(/^a: QA 환경의 '관리자' 세션을 쓸 수 없습니다\. .*복호화할 수 없습니다.*\(TC-02, TC-03\)$/),
    ]);
    expect([service.store.listRuns(), vi.mocked(runCase).mock.calls]).toEqual([[], []]);
  });
  it('삭제한 세션을 가리키는 케이스는 막고, 같은 이름으로 다시 만들어도 이어지지 않는다', async () => {
    const s = site('a', 1);
    const key = s.profile('판매자');
    for (const env of ['QA', '운영(KR)']) await s.login(key, 'v', env);
    s.use(0, key);
    service.selectSession(s.env().id, key);
    expect(s.view().profiles[0]!.caseCount).toBe(1);
    await expect(service.deleteProfile(s.siteId, key, 0)).rejects.toThrow(/케이스가 1개로 바뀌어/);
    await service.deleteProfile(s.siteId, key, 1);
    expect(['QA', '운영(KR)'].map((env) => existsSync(s.folder(s.env(env).env_key, key)))).toEqual([false, false]);
    const again = s.profile('판매자');
    await s.login(again, 'v');
    expect(s.view().suites[0]!.cases[0]!.session).toEqual({ kind: 'deleted' });
    expect(currentSession(s.view(), s.view().envs[0]!)).toMatchObject({ deleted: true });
    await expect(s.run()).rejects.toThrow('a: QA 환경에서 삭제된 세션을 쓰려고 합니다. 세션을 다시 골라 주세요. (TC-01)');
    expect(() => service.store.exportSpec(s.siteId)).toThrow(/삭제된 세션을 가리키는 케이스.*TC-01/);
    // 세션을 다시 고르지 않아도 다른 내용은 저장된다.
    service.store.updateCase(s.cases[0]!.id, { ...text, title: '새 제목' });
    expect(s.view().suites[0]!.cases[0]).toMatchObject({ title: '새 제목', session: { kind: 'deleted' } });
    s.use(0, again);
    await s.run();
    expect(used()).toEqual(['v']);
  });
  it('다른 사이트의 세션은 지정할 수도 고를 수도 없다', () => {
    const [a, b] = [site('a'), site('b')];
    const key = b.profile('관리자');
    expect(() => a.use(0, key)).toThrow(/세션을 찾을 수 없습니다/);
    expect(() => service.selectSession(a.env().id, key)).toThrow(/세션을 찾을 수 없습니다/);
  });
  it('실행하는 동안 이름을 바꾸거나 다시 로그인한 것처럼 파일이 바뀌거나 기한이 지나도 시작할 때의 세션을 쓴다', async () => {
    const s = site();
    const key = s.profile('판매자', '메모');
    await s.login(key, 'start');
    service.selectSession(s.env().id, key);
    const file = join(s.folder(s.env().env_key, key), 'storageState.enc');
    const now = Date.now();
    const rejected: (string | null)[] = [];
    vi.mocked(runCase).mockImplementationOnce(async () => {
      service.saveProfile(s.siteId, key, '바뀐 이름', '바뀐 메모', null);
      service.selectSession(s.env().id, 'none');
      writeFileSync(file, 'x');
      rejected.push(await failure(service.deleteProfile(s.siteId, key, 0)), await failure(service.clearAllSessions()), await failure(s.save(s.envs().slice(0, 1))));
      vi.spyOn(Date, 'now').mockReturnValue(now + 90 * DAY);
      return passed;
    });
    const run = await s.run();
    vi.restoreAllMocks();
    expect(rejected).toEqual([1, 2, 3].map(() => expect.stringMatching(/실행 중에는/)));
    expect(used()).toEqual(['start', 'start', 'start']);
    expect(run.results.map((r) => r.session.name)).toEqual(['판매자', '판매자', '판매자']);
  });
  it('일괄 실행: 실제로 실행할 환경과 세션을 미리 알리고, 한 사이트라도 막히면 시작하지 않는다', async () => {
    const [a, b] = [site('a'), site('b', 1)];
    const key = b.profile('관리자');
    b.use(0, key);
    service.store.setLastEnv(b.siteId, b.env('운영(KR)').id);
    service.store.setCasesEnabled([a.cases[0]!.id], false);
    expect(service.getBatch()).toEqual([
      { siteId: a.siteId, siteName: 'a', envName: 'QA', production: false, caseCount: 2, sessions: ['비로그인'] }, { siteId: b.siteId, siteName: 'b', envName: '운영(KR)', production: true, caseCount: 1, sessions: ['관리자'] },
    ]);
    expect(await failure(service.startBatch())).toBe("b: 운영(KR) 환경의 '관리자' 세션에 로그인이 필요합니다. 로그인하거나 인증 헤더를 등록하거나 다른 세션을 골라 주세요. (TC-01)");
    expect(service.store.listRuns()).toEqual([]);
  });
});

describe('qa-spec.md', () => {
  const roundTrip = (siteId: number, edit = (s: string) => s) => { const md = edit(serializeQaSpec(service.store.exportSpec(siteId))); return { md, result: service.store.importSpec(siteId, parseQaSpec(md)) }; };
  it('세션 이름만 내보내고, 이름으로 다시 찾는다. 줄이 없는 예전 파일은 지정을 그대로 둔다', async () => {
    const s = site();
    const key = s.profile('판매자 "특가"', '실결제 주의');
    await s.login(key, 'cookie-value');
    s.use(0, 'none');
    s.use(1, key);
    const { md, result } = roundTrip(s.siteId);
    expect(result).toEqual({ added: 0, updated: 3, missing: [] });
    for (const hidden of ['실결제', 'cookie-value', key, '저장됨']) expect(md).not.toContain(hidden);
    const kinds = () => s.view().suites[0]!.cases.map((c) => c.session.kind);
    expect(kinds()).toEqual(['guest', 'profile', 'current']);
    roundTrip(s.siteId, (x) => x.replace(/^ {2}- 세션:.*\n/gm, ''));
    expect(kinds()).toEqual(['guest', 'profile', 'current']);
  });
  it('찾지 못한 세션은 알리고, 다시 고를 때까지 막으며, 다시 내보내면 이름이 남는다', async () => {
    const [a, b] = [site('a', 1), site('b', 1)];
    a.use(0, a.profile('판매자'));
    const md = serializeQaSpec(service.store.exportSpec(a.siteId));
    expect(service.store.importSpec(b.siteId, parseQaSpec(md))).toMatchObject({ missing: ['TC-01'] });
    expect(b.view().suites.flatMap((x) => x.cases)[0]!.session).toEqual({ kind: 'missing', name: '판매자' });
    await expect(b.run()).rejects.toThrow("b: 가져온 파일에 적힌 세션('판매자')을 찾지 못한 케이스가 있습니다. 케이스 편집에서 세션을 다시 골라 주세요. (TC-01)");
    expect(serializeQaSpec(service.store.exportSpec(b.siteId))).toContain('- 세션: "판매자"');
    b.profile('판매자');
    expect(b.view().suites.flatMap((x) => x.cases)[0]!.session.kind).toBe('missing');
    expect(service.store.importSpec(b.siteId, parseQaSpec(md))).toMatchObject({ missing: [] });
  });
  it('파일의 세션 이름에 비밀 값이 있으면 아무것도 가져오지 않는다', () => {
    const s = site('a', 1);
    const before = s.view();
    expect(() => roundTrip(s.siteId, (x) => x.replace('현재 선택된 세션', '"비밀번호: hunter2"').replace('1번', '바뀜'))).toThrow(/비밀번호나 토큰으로 보이는/);
    expect(s.view()).toEqual(before);
  });
});

describe('스캔', () => {
  it('고른 환경의 세션으로 스캔하고 무엇을 쓰는지 알리며, 이름과 메모와 환경 이름은 AI에 보내지 않는다', async () => {
    const s = site();
    const key = s.profile('비밀직함', '비밀메모');
    await s.login(key, 'scan');
    service.selectSession(s.env().id, key);
    await service.setApiKey('anthropic', 'k');
    vi.mocked(crawlSite).mockImplementation(async (o) => {
      o.onProgress?.({ path: '/', visited: 1, queued: 0, maxPages: 1 } as never);
      return { title: 'a', origin: '', finalUrl: 'http://qa.a.test/', favicon: null, map: { site: 'a', base: 'http://qa.a.test/', pages: [], api: [] }, stats: { pages: 1, duplicatesSkipped: 0, failed: [], mapChars: 1 } };
    });
    vi.mocked(generateChecklist).mockResolvedValue({ suites: [] } as never);
    await service.scan('http://qa.a.test/', [], [], s.env().id);
    expect((vi.mocked(crawlSite).mock.lastCall![0].storageState as StorageState).cookies[0]!.value).toBe('scan');
    expect(events.find(([n]) => n === 'scan')![1]).toMatchObject({ target: { envName: 'QA', session: { name: '비밀직함' } } });
    await service.generateDraft(s.siteId);
    await s.run();
    const sent = JSON.stringify([vi.mocked(generateChecklist).mock.calls.map(([, map, o]) => [map, o?.env]), vi.mocked(runCase).mock.calls.map(([{ browser: _b, ...o }]) => o)]);
    for (const hidden of ['비밀직함', '비밀메모', '"QA"', key]) expect(sent).not.toContain(hidden);
    await service.scan('http://new.test/', [], []);
    expect(events.filter(([n]) => n === 'scan').at(-1)![1]).toMatchObject({ target: { envName: null, session: { key: 'none' } } });
  });
  it('로그인이 필요한 세션을 골랐으면 비로그인으로 넘어가지 않고 막는다', async () => {
    const s = site();
    service.selectSession(s.env().id, s.profile('관리자'));
    await expect(service.scan('http://qa.a.test/', [], [], s.env().id)).rejects.toThrow("a: QA 환경의 '관리자' 세션에 로그인이 필요합니다.");
    expect(crawlSite).not.toHaveBeenCalled();
  });

  describe('http와 https', () => {
    /** 스캔하고, 크롤러에 넘긴 쿠키와 화면에 알린 환경·세션을 돌려준다. */
    const scan = async (url: string, envId: number | null = null) => {
      await service.setApiKey('anthropic', 'k');
      vi.mocked(generateChecklist).mockResolvedValue({ suites: [] } as never);
      vi.mocked(crawlSite).mockImplementationOnce(async (o) => {
        o.onProgress?.({ path: '/', visited: 0, queued: 0, maxPages: 1 });
        return { title: 'a', origin: '', finalUrl: url, favicon: null, map: { site: 'a', base: url, pages: [], api: [] }, stats: { pages: 1, duplicatesSkipped: 0, failed: [], mapChars: 1 } };
      });
      const { siteId } = await service.scan(url, [], [], envId);
      const { target } = events.filter(([n]) => n === 'scan').at(-1)![1] as { target: { envName: string | null; session: { name: string } } };
      return { siteId, cookie: (vi.mocked(crawlSite).mock.lastCall![0].storageState as StorageState | undefined)?.cookies[0]!.value, env: target.envName, session: target.session.name, ai: vi.mocked(generateChecklist).mock.lastCall?.[2]?.env };
    };
    /** 환경마다 로그인해 둔 사이트. 쿠키의 값은 환경 이름이다. */
    const loggedIn = async (list: [name: string, url: string, production: boolean][]) => {
      const { siteId } = service.createSite('b', list.map(([name, url, production]) => ({ name, url, production })));
      const { key } = service.saveProfile(siteId, null, '관리자', '', null);
      const envs = service.store.listEnvs(siteId);
      for (const e of envs) { service.selectSession(e.id, key); await login(e.id, key, e.name); }
      return { siteId, last: (name: string) => sql(`UPDATE sites SET last_env_id = ${envs.find((e) => e.name === name)!.id}`), id: (name: string) => envs.find((e) => e.name === name)!.id };
    };

    it('https에 로그인한 세션을 http 스캔에 쓰지 않고 비로그인으로 알린다. 같은 사이트에 이어지고 운영 환경 보호도 남는다', async () => {
      const s = await loggedIn([['운영', 'https://www.b.test/', true]]);
      expect(await scan('http://b.test/')).toEqual({ siteId: s.siteId, cookie: undefined, env: null, session: '비로그인', ai: 'prod' });
      expect(await scan('https://b.test:443/')).toMatchObject({ cookie: '운영', env: '운영', session: '관리자' });
    });
    it('같은 호스트에 둘 다 있으면 마지막에 쓴 환경과 상관없이 스킴이 맞는 환경의 세션을 쓴다', async () => {
      const s = await loggedIn([['평문', 'http://b.test/', false], ['보안', 'https://b.test/', true]]);
      s.last('보안');
      expect(await scan('http://www.b.test:80/')).toMatchObject({ cookie: '평문', env: '평문' });
      s.last('평문');
      expect(await scan('https://b.test/')).toMatchObject({ cookie: '보안', env: '보안' });
    });
    it('스킴까지 같은 환경이 여럿이면 마지막에 쓴 환경을 고르고, 포트가 다르면 등록하지 않은 주소다', async () => {
      const s = await loggedIn([['하나', 'https://b.test/a', true], ['둘', 'https://b.test/b', true]]);
      s.last('둘');
      expect(await scan('https://b.test/')).toMatchObject({ cookie: '둘', env: '둘' });
      expect(await scan('https://b.test:8443/')).toMatchObject({ cookie: undefined, env: null });
    });
    it('맞는 환경이 없고 같은 호스트에 운영 환경이 하나라도 있으면 AI에 운영 환경으로 알린다', async () => {
      const s = await loggedIn([['검증', 'https://b.test/qa', false], ['운영', 'https://b.test/', true]]);
      s.last('검증');
      expect(await scan('http://b.test/')).toMatchObject({ cookie: undefined, env: null, ai: 'prod' });
    });
    it('고른 환경과 스킴이 다르면 거부하고 요청하지 않는다', async () => {
      const s = await loggedIn([['운영', 'https://b.test/', true]]);
      await expect(service.scan('http://b.test/', [], [], s.id('운영'))).rejects.toThrow('스캔할 주소가 고른 환경의 주소와 다릅니다.');
      expect(crawlSite).not.toHaveBeenCalled();
    });
  });
  it('실패해도 스캔이 끝났다고 알린다', async () => {
    vi.mocked(crawlSite).mockRejectedValueOnce(new Error('끝'));
    const before = events.length;
    await expect(service.scan('http://new.test/', [], [])).rejects.toThrow('끝');
    expect([events.slice(before).at(-1)?.[0], service.getState().scanning]).toEqual(['changed', false]);
  });
});

describe('보관 기한', () => {
  const ready = async () => { const s = site(); const key = s.profile('관리자'); await s.login(key, 'v'); service.selectSession(s.env().id, key); return { s, key, file: join(s.folder(s.env().env_key, key), 'storageState.enc') }; };
  const later = (ms: number) => { const now = Date.now(); vi.spyOn(Date, 'now').mockReturnValue(now + ms); };
  const session = (s: ReturnType<typeof site>) => s.view().envs[0]!.sessions[0]!;
  afterEach(() => { vi.restoreAllMocks(); });

  it('기한이 지나면 지우지 않고 막으며, 기한을 늘리면 다시 쓴다', async () => {
    const { s, file } = await ready();
    const { at } = session(s);
    expect(session(s)).toMatchObject({ status: 'ready', expiresAt: at! + 7 * DAY });
    later(7 * DAY - 60_000);
    expect(session(s).status).toBe('ready');
    vi.restoreAllMocks();
    later(8 * DAY);
    expect(session(s)).toMatchObject({ status: 'expired', at, note: expect.stringMatching(/보관 기한이 지났습니다/) });
    await expect(s.run()).rejects.toThrow(/QA 환경의 '관리자' 세션을 쓸 수 없습니다. .*기한이 지났습니다/);
    expect(existsSync(file)).toBe(true);
    for (const days of ['30', 'never'] as const) {
      await service.saveSettings({ ...service.store.getSettings(), sessionDays: days });
      expect(session(s)).toMatchObject({ status: 'ready', expiresAt: days === '30' ? at! + 30 * DAY : null });
    }
    vi.mocked(runCase).mockResolvedValue(passed);
    await s.run();
    expect(used()).toEqual(['v', 'v', 'v']);
  });
  it('만료된 세션은 빈 창에서 다시 로그인하고, 완료를 눌러야만 바뀐다', async () => {
    const { s, key, file } = await ready();
    const before = readFileSync(file, 'utf8');
    later(8 * DAY);
    let storage!: LoginStorage;
    vi.mocked(openLoginSession).mockImplementationOnce(async (_u, o) => { storage = o as LoginStorage; return { save: async () => {}, cancel: async () => {}, done: Promise.resolve({ saved: false }) }; });
    await service.startLogin(s.env().id, key);
    expect([storage.state, storage.saveOnClose]).toEqual([undefined, false]);
    await vi.waitFor(() => expect(service.getState().login).toBeNull());
    expect(readFileSync(file, 'utf8')).toBe(before);
  });
  it('저장 시각이 미래면 만료로 막고 시계를 확인하라고 한다. 조금 앞선 것은 괜찮다', async () => {
    const { s } = await ready();
    later(-30 * 60_000);
    expect(session(s).status).toBe('ready');
    vi.restoreAllMocks();
    later(-2 * DAY);
    expect(session(s)).toMatchObject({ status: 'expired', note: expect.stringMatching(/날짜와 시간/) });
  });
  it('설정이 손상되면 7일로 본다', async () => {
    const { s } = await ready();
    const { at } = session(s);
    sql(`INSERT OR REPLACE INTO app_settings VALUES ('settings', '{"sessionDays":"999"}')`);
    await service.dispose();
    service = new Service(dir, '0', () => {}, 'github-light');
    await service.checkSessions();
    expect(service.store.readSettings()).toMatchObject({ damaged: true, settings: { sessionDays: '7' } });
    expect(session(s).expiresAt).toBe(at! + 7 * DAY);
  });
});

describe('모두 삭제', () => {
  const plain = (path: string) => { mkdirSync(join(dir, 'sessions', path, '..'), { recursive: true }); writeFileSync(join(dir, 'sessions', path), '{"cookies":[]'); };
  it('등록되지 않은 사이트의 세션, 평문, 임시 파일까지 지우고, 프로필과 지정은 남긴다', async () => {
    const s = site();
    const [key, broken] = [s.profile('관리자'), s.profile('판매자')];
    await s.login(key, 'v');
    s.use(0, key);
    plain(`${s.siteId}/${s.env().env_key}/${broken}/storageState.enc`);
    plain('99/local/storageState.json');
    plain('98/prod/storageState.json.tmp');
    mkdirSync(join(dir, 'sessions/97/local/default/storageState.enc'), { recursive: true });
    expect(await service.countSessions()).toMatchObject({ unavailable: 1 });
    await service.clearAllSessions();
    expect(existsSync(join(dir, 'sessions'))).toBe(false);
    await service.checkSessions();
    expect(s.view()).toMatchObject({ profiles: [{ name: '관리자', caseCount: 1 }, { name: '판매자' }], envs: [{ sessions: [{ status: 'none' }, { status: 'none' }] }, {}] });
    expect(await service.countSessions()).toEqual({ total: 0, unavailable: 0, headers: 0 });
    await s.login(key, 'again');
    await service.checkSessions();
    expect(s.view().envs[0]!.sessions[0]!.status).toBe('ready');
  });
  it('세는 동안 사라진 쓰다 만 임시 파일은 개수에 넣지 않지만, 남은 파일은 모두 지운다', async () => {
    const s = site();
    await s.login(s.profile('관리자'), 'v');
    plain('98/prod/storageState.json.tmp');
    plain('97/unknown/leftover.txt');
    expect(await service.countSessions()).toEqual({ total: 1, unavailable: 0, headers: 0 });
    await service.clearAllSessions();
    expect(existsSync(join(dir, 'sessions'))).toBe(false);
  });
  it('일부가 남으면 실패로 알리고, 나머지는 지운다', async () => {
    const s = site();
    const [a, b] = [s.profile('관리자'), s.profile('판매자')];
    for (const k of [a, b]) await s.login(k, k);
    disk.fail = (p) => p.includes(a) && p.endsWith('.enc');
    await expect(service.clearAllSessions()).rejects.toThrow(/모두 지우지 못했습니다/);
    expect([a, b].map((k) => existsSync(join(s.folder(s.env().env_key, k), 'storageState.enc')))).toEqual([true, false]);
  });
  it('스캔과 로그인 중에는 막는다', async () => {
    const s = site();
    const key = s.profile('관리자');
    let finish!: () => void;
    vi.mocked(crawlSite).mockImplementationOnce(() => new Promise((_r, reject) => { finish = () => reject(new Error('끝')); }));
    const scanning = failure(service.scan('http://qa.a.test/', [], []));
    await vi.waitFor(() => expect(crawlSite).toHaveBeenCalled());
    await expect(service.clearAllSessions()).rejects.toThrow(/스캔이 끝난 뒤/);
    finish();
    await scanning;
    let close!: (v: { saved: boolean }) => void;
    vi.mocked(openLoginSession).mockImplementationOnce(async () => ({ save: async () => {}, cancel: async () => close({ saved: false }), done: new Promise((r) => { close = r; }) }));
    await service.startLogin(s.env().id, key);
    await expect(service.clearAllSessions()).rejects.toThrow(/로그인 창을 먼저/);
    await service.finishLogin(false);
  });
});

it('실행 기록 폴더를 지우지 못하면 사이트와 기록을 남기고, 경로 없이 알린다', async () => {
  const s = site();
  const { id } = await s.run();
  mkdirSync(join(dir, 'runs', String(id), '1'), { recursive: true });
  disk.fail = (p) => p.endsWith(join('runs', String(id)));
  const message = await failure(service.deleteSite(s.siteId));
  expect(message).toMatch(/^실행 기록 폴더 1개를 지우지 못해 사이트를 삭제하지 않았습니다\(EBUSY\)/);
  expect(message).not.toContain(dir);
  expect([service.store.listSiteIds(), service.store.getRun(id).results.length]).toEqual([[s.siteId], 3]);
  disk.fail = null;
  await service.deleteSite(s.siteId);
  expect([service.store.listSiteIds(), existsSync(join(dir, 'runs', String(id)))]).toEqual([[], false]);
});
