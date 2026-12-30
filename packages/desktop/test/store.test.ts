import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLI_PRESETS, DEFAULT_MODELS, specHash, type CachedStep, type CaseRunResult, type CrawlResult, type ViewportKind } from '@qa-pilot/core';
import { CONNECTIONS, DRAFT_MODES, OPENAI_APIS, PROVIDERS, VIEWPORT_KINDS } from '../src/shared/api';
import { Store } from '../src/main/db';
import { DbClient } from '../src/main/db/client';
import { migrate } from '../src/main/db/schema';

let dir: string;
let file: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qa-pilot-store-'));
  file = join(dir, 'test.sqlite');
  store = new Store(file, () => null);
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
const GUEST = { key: 'none', name: '비로그인', memo: '' };
const raw = <T>(f: (db: Database.Database) => T): T => { const db = new Database(file); try { return f(db); } finally { db.close(); } };

function site(name = 'a', cases = 1) {
  const id = store.createSite(name, [{ name: 'Local', url: `http://${name}/`, production: false }]);
  for (let i = 1; i <= cases; i++) store.addCase(id, null, `${i}번 케이스`);
  return { id, env: store.defaultEnv(id)!, cases: store.casesForRun(id, null) };
}
type Site = ReturnType<typeof site>;
const cacheOf = (c: Site['cases'][number], value: string) => ({ version: 1, specHash: specHash(c), steps: [
  { action: 'goto', intent: '진입', relativePath: '/' }, { action: 'click', intent: '클릭', locator: { by: 'text', value } }, { action: 'assert_text_visible', intent: '확인', value: 'x' },
] as CachedStep[] });
const heals: CaseRunResult['heals'] = [{ stepIndex: 2, intent: '클릭', beforeLocator: { by: 'text', value: 'a' }, beforeText: '전', afterLocator: { by: 'text', value: 'b' }, afterText: '후', reason: '' }];
const passed = (extra: Partial<CaseRunResult> = {}): CaseRunResult => ({ status: 'passed', summary: '', steps: [], diagnostics: [], durationMs: 1, usage: { inputTokens: 0, outputTokens: 0, llmCalls: 0 }, executionMode: 'ai', ...extra });
/** 모든 케이스를 캐시로 실행해 복구 제안까지 남긴다. */
function playAll(s: Site, viewport: ViewportKind = 'pc') {
  const runId = store.createRun(s.env, false, 'm');
  for (const c of s.cases) {
    const base = cacheOf(c, 'a');
    store.saveCache(c.id, viewport, base);
    const resultId = store.startResult(runId, c, viewport, 'cached', GUEST);
    expect(store.recordResult({ runId, resultId, caseId: c.id, viewport, base, model: null, result: passed({ executionMode: 'self-healed', heals, proposedCache: cacheOf(c, 'b') }) })).toEqual({ proposed: true });
  }
  store.finishRun(runId, 'done');
  return runId;
}

describe('깨진 JSON', () => {
  const BROKEN = ['', '{깨짐', 'null', '[]', '[1]', '5', '"글자"', 'true'];
  const put = (value: string) => raw((d) => d.prepare("INSERT OR REPLACE INTO app_settings VALUES ('settings', ?)").run(value));
  const stored = () => raw((d) => d.prepare("SELECT value FROM app_settings WHERE key = 'settings'").pluck().get());

  it.each(BROKEN)('설정이 %j이면 기본값으로 읽고 저장된 값은 그대로 둔다', (value) => {
    const defaults = store.getSettings();
    put(value);
    expect(store.getSettings()).toEqual(defaults);
    expect(stored()).toBe(value);
  });
  it('형식이 다른 항목만 기본값으로 읽는다', () => {
    const defaults = store.getSettings();
    put(JSON.stringify({ headed: false, maxSteps: '7', timeoutSec: null, crawlPages: 9, models: { anthropic: null, gemini: { run: 'g', draft: 3 }, openai: [] }, cli: { preset: 'codex', paths: 5, models: { codex: 'm' }, customArgs: [1] } }));
    expect(store.getSettings()).toEqual({
      ...defaults, headed: false, crawlPages: 9, models: { ...defaults.models, gemini: { run: 'g', draft: DEFAULT_MODELS.gemini.draft } },
      cli: { ...defaults.cli, preset: 'codex', models: { ...defaults.cli.models, codex: 'm' } },
    });
  });
  it.each([
    ['connection', 'mcp'], ['provider', 'mistral'], ['draftMode', 'AUTO'], ['openaiApi', ''], ['defaultViewport', 'tablet'],
  ])('%s가 고를 수 없는 값 %j이면 기본값으로 읽고 손상으로 알린다', (key, value) => {
    const { settings: defaults, damaged } = store.readSettings();
    expect(damaged).toBe(false);
    put(JSON.stringify({ ...defaults, maxSteps: 7, [key]: value }));
    expect(store.readSettings()).toEqual({ settings: { ...defaults, maxSteps: 7 }, damaged: true });
  });
  it('CLI 종류만 틀리면 나머지 CLI 설정은 그대로 읽는다', () => {
    const { cli, ...rest } = store.getSettings();
    const saved = { ...cli, paths: { ...cli.paths, codex: 'x' } };
    put(JSON.stringify({ ...rest, cli: { ...saved, preset: 'codex2' } }));
    expect(store.readSettings()).toEqual({ settings: { ...rest, cli: saved }, damaged: true });
  });
  it('고를 수 있는 값은 모두 손상이 아니다', () => {
    const defaults = store.getSettings();
    const all = [
      ...CONNECTIONS.map((connection) => ({ connection })), ...PROVIDERS.map((provider) => ({ provider })), ...DRAFT_MODES.map((draftMode) => ({ draftMode })),
      ...OPENAI_APIS.map((openaiApi) => ({ openaiApi })), ...VIEWPORT_KINDS.map((defaultViewport) => ({ defaultViewport })), ...CLI_PRESETS.map((preset) => ({ cli: { ...defaults.cli, preset } })),
    ];
    expect(all).toHaveLength(17);
    for (const patch of all) {
      put(JSON.stringify({ ...defaults, ...patch }));
      expect(store.readSettings()).toEqual({ settings: { ...defaults, ...patch }, damaged: false });
    }
  });
  it('저장한 설정은 그대로 돌아오고, 기본값을 고쳐도 다음 읽기에 섞이지 않는다', () => {
    const changed = { ...store.getSettings(), provider: 'openai' as const, openaiBaseUrl: 'http://127.0.0.1:1/v1', maxSteps: 3, failOnHardErrors: false };
    changed.cli.customArgs.push('--x');
    expect(store.getSettings().cli.customArgs).toEqual([]);
    store.saveSettings(changed);
    expect(store.getSettings()).toEqual(changed);
  });

  const map = { site: 'a', base: 'http://a/', pages: [], api: [] };
  const stats = { pages: 1, duplicatesSkipped: 0, failed: [], mapChars: 10 };
  it.each([...BROKEN, '{}', '{"map":null,"stats":null}', '{"map":[],"stats":[]}', '{"map":3,"stats":{"pages":"1"}}'])('스캔 기록이 %j이면 스캔하지 않은 것으로 다룬다', (value) => {
    const s = site();
    store.upsertScan({ title: 'a', origin: 'http://a', finalUrl: 'http://a/', favicon: null, map, stats } satisfies CrawlResult, 'http://a/');
    expect([store.getScanMap(s.id), store.getSite(s.id).scan]).toEqual([map, { at: expect.any(Number), ...stats }]);
    raw((d) => d.prepare('UPDATE sites SET scan_json = ?').run(value));
    expect([store.getScanMap(s.id), store.getSite(s.id).scan]).toEqual([null, null]);
    expect(store.getSite(s.id).suites[0]!.cases).toHaveLength(1);
  });
});

describe('쿼리 수', () => {
  /** 준비한 문이 아니라 실제로 실행한 문을 센다. */
  function count(f: () => unknown): number {
    const statement = raw((d) => Object.getPrototypeOf(d.prepare('SELECT 1')) as Database.Statement);
    const spies = (['all', 'get', 'run', 'iterate'] as const).map((m) => vi.spyOn(statement, m));
    try { f(); return spies.reduce((n, spy) => n + spy.mock.calls.length, 0); } finally { spies.forEach((spy) => spy.mockRestore()); }
  }
  it('케이스와 그룹이 늘어도 getSite의 쿼리 수가 같다', () => {
    const one = site('one');
    playAll(one);
    const many = site('many', 30);
    store.addSuites(many.id, [1, 2, 3].map((n) => ({ name: `그룹 ${n}`, cases: [{ code: '', title: 't', steps: '', expected: '', path: '', enabled: true }] })));
    many.cases = store.casesForRun(many.id, null);
    playAll(many);
    playAll(many, 'mobile');
    const base = count(() => store.getSite(one.id));
    expect(base).toBeGreaterThan(0);
    expect(count(() => store.getSite(many.id))).toBe(base);
    const cases = store.getSite(many.id).suites.flatMap((x) => x.cases);
    expect(cases).toHaveLength(33);
    for (const c of cases) expect(c.caches).toMatchObject([{ viewport: 'pc', ready: true, heal: { items: [{ afterText: '후' }] } }, { viewport: 'mobile', ready: true, heal: { items: [{}] } }]);
  });
  it('실행이 늘어도 listRuns의 쿼리 수가 같고, 하나씩 읽은 것과 결과가 같다', () => {
    const s = site('a', 3);
    playAll(s);
    const base = count(() => store.listRuns());
    expect(base).toBeGreaterThan(0);
    store.createRun(s.env, false, '결과 없음');
    const ids = Array.from({ length: 34 }, () => playAll(s));
    expect(count(() => store.listRuns())).toBe(base);
    const runs = store.listRuns();
    expect(runs.map((r) => r.id)).toEqual(ids.slice(-30).reverse());
    expect(runs).toEqual(runs.map((r) => store.getRun(r.id)));
    expect(runs.map((r) => r.results.filter((x) => x.healPending).length)).toEqual([3, ...Array(29).fill(0)]);
    expect(store.listRuns(40).at(-2)!.results).toEqual([]);
  });
  it('사이트를 고르는 조회는 집계하지 않고 대시보드와 순서가 같다', () => {
    const ids = ['a', 'b', 'c'].map((n) => site(n).id);
    raw((d) => d.prepare('UPDATE sites SET created_at = ? WHERE id = ?').run(1, ids[2]));
    expect(store.listSiteIds()).toEqual([ids[2], ids[0], ids[1]]);
    expect(store.listSiteIds()).toEqual(store.dashboard().sites.map((s) => s.id));
    expect([store.getSiteBasic(ids[1]!), store.getSiteBasic(999)]).toEqual([{ id: ids[1], name: 'b' }, undefined]);
    expect(count(() => store.listSiteIds())).toBe(1);
  });
  it('복구 제안은 사이트와 실행으로 좁힌다', () => {
    const [a, b] = [site('a', 2), site('b')];
    const [first, second] = [playAll(a), playAll(b)];
    const of = (filter?: { siteId?: number; runId?: number }) => store.pendingHeals(filter).map((h) => h.runId).sort();
    expect([of(), of({}), of({ siteId: a.id }), of({ runId: second }), of({ siteId: a.id, runId: second })]).toEqual([[first, first, second], [first, first, second], [first, first], [second], []]);
  });
});

describe('트랜잭션', () => {
  const dump = () => raw((d) => ['cached_steps', 'pending_heals', 'run_results', 'test_runs', 'test_cases', 'test_suites', 'sites', 'site_environments'].map((t) => d.prepare(`SELECT * FROM ${t}`).all()));
  /** 마지막에 쓰는 표에서 실패하게 만든다. */
  const failOn = (event: string) => raw((d) => d.exec(`CREATE TRIGGER fail BEFORE ${event} BEGIN SELECT RAISE(ABORT, '강제 실패'); END`));
  function rollsBack(event: string, f: () => unknown) {
    const before = dump();
    failOn(event);
    expect(f).toThrow('강제 실패');
    expect(dump()).toEqual(before);
    raw((d) => d.exec('DROP TRIGGER fail'));
    f();
    expect(dump()).not.toEqual(before);
  }
  it('결과를 저장하다 실패하면 캐시, 복구 제안, 모델도 남지 않는다', () => {
    const s = site();
    const c = s.cases[0]!;
    const runId = store.createRun(s.env, false, 'm');
    const resultId = store.startResult(runId, c, 'pc', 'ai', GUEST);
    rollsBack('UPDATE ON run_results', () => store.recordResult({ runId, resultId, caseId: c.id, viewport: 'pc', base: null, model: null, result: passed({ cache: cacheOf(c, 'a') }) }));
    const base = cacheOf(c, 'a');
    rollsBack('UPDATE OF model ON test_runs', () => store.recordResult({ runId, resultId, caseId: c.id, viewport: 'pc', base, model: 'ai', result: passed({ heals, proposedCache: cacheOf(c, 'b') }) }));
    expect(store.pendingHeals()).toHaveLength(1);
  });
  it('제안을 수락하다 실패하면 제안과 기존 캐시가 그대로다', () => {
    const s = site();
    playAll(s);
    rollsBack('UPDATE ON cached_steps', () => store.acceptHeal(s.cases[0]!.id, 'pc'));
    expect(store.getCache(s.cases[0]!, 'pc')).toEqual(cacheOf(s.cases[0]!, 'b'));
  });
  it('체크리스트와 스캔을 저장하다 실패하면 앞서 바꾼 것도 되돌린다', () => {
    const s = site('a', 2);
    const c = (code: string) => ({ code, title: '새 내용', steps: '', expected: '', path: '', enabled: true });
    rollsBack('INSERT ON test_cases', () => store.importSpec(s.id, { title: '', url: '', suites: [{ name: '새 그룹', cases: [c('TC-01'), c('TC-90')] }] }));
    rollsBack('UPDATE OF scan_json ON sites', () => store.upsertScan({ title: 'n', origin: '', finalUrl: '', favicon: null, map: { site: '', base: '', pages: [], api: [] }, stats: { pages: 0, duplicatesSkipped: 0, failed: [], mapChars: 0 } }, 'http://new/'));
  });
  it('마이그레이션이 도중에 실패하면 표도 버전도 남지 않는다', () => {
    const db = new DbClient(join(dir, 'broken.sqlite'));
    try {
      db.raw.exec('CREATE TABLE test_cases (id INTEGER)'); // 첫 마이그레이션이 sites를 만든 뒤 여기서 부딪힌다
      expect(() => migrate(db)).toThrow(/test_cases/);
      expect(db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map((t) => t.name)).toEqual(['test_cases']);
      expect(db.raw.pragma('user_version', { simple: true })).toBe(0);
      db.raw.exec('DROP TABLE test_cases');
      migrate(db);
      expect(db.raw.pragma('user_version', { simple: true })).toBe(7);
    } finally { db.close(); }
  });
});

describe('저장소를 여는 도중의 실패', () => {
  /** 연결이 남아 있으면 Windows에서는 이름을 바꿀 수 없고, 어디서나 WAL 파일이 남는다. */
  const expectClosed = (path: string) => {
    expect([existsSync(`${path}-wal`), existsSync(`${path}-shm`)]).toEqual([false, false]);
    renameSync(path, `${path}.moved`);
    renameSync(`${path}.moved`, path);
  };
  const failing = (sql: string) => {
    const path = join(dir, 'failing.sqlite');
    const db = new Database(path);
    try { db.exec(sql); } finally { db.close(); }
    return path;
  };
  const running = () => {
    store.createRun(site().env, false, 'm');
    store.close();
    raw((d) => d.exec("CREATE TRIGGER fail BEFORE UPDATE ON test_runs BEGIN SELECT RAISE(ABORT, '정리 실패'); END"));
    return file;
  };
  it.each([
    ['마이그레이션', () => failing('CREATE TABLE test_cases (id INTEGER)'), /test_cases/],
    ['더 새로운 버전', () => failing('PRAGMA user_version = 99'), /더 새로운 버전/],
    ['남은 실행 정리', running, /정리 실패/],
    ['DB가 아닌 파일', () => { const path = join(dir, 'text.sqlite'); writeFileSync(path, '데이터베이스가 아닌 파일 '.repeat(200)); return path; }, /not a database/],
  ])('%s에서 실패하면 원래 오류를 던지고 파일을 놓아준다', (_name, make, error) => {
    const path = make();
    expect(() => new Store(path, () => null)).toThrow(error);
    expectClosed(path);
  });
  it('닫는 것까지 실패해도 원래 오류를 던진다', () => {
    const path = failing('PRAGMA user_version = 99');
    const { close } = DbClient.prototype;
    const spy = vi.spyOn(DbClient.prototype, 'close').mockImplementation(function (this: DbClient) { close.call(this); throw new Error('닫기 실패'); });
    try { expect(() => new Store(path, () => null)).toThrow(/더 새로운 버전/); expect(spy).toHaveBeenCalledOnce(); } finally { spy.mockRestore(); }
    expectClosed(path);
  });
});
