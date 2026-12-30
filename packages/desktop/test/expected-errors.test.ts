import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseQaSpec, serializeQaSpec, specHash, type CachedStep, type CaseRunResult, type Diagnostic, type ExpectedErrorRule } from '@qa-pilot/core';
import { Store } from '../src/main/db';
import { DbClient } from '../src/main/db/client';
import { migrate } from '../src/main/db/schema';

let dir: string;
let file: string;
let store: Store;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'qa-pilot-rules-')); file = join(dir, 'test.sqlite'); store = new Store(file, () => null); });
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
const raw = <T>(f: (db: Database.Database) => T): T => { const db = new Database(file); try { return f(db); } finally { db.close(); } };

const deny: ExpectedErrorRule = { kind: 'http', status: 403, pattern: '/api/admin' };
const denied: Diagnostic = { kind: 'http', stepIndex: 2, message: '[403 Forbidden] GET http://a/api/admin?token=***', url: 'http://a/api/admin?token=***&q=1', method: 'GET', status: 403, firstParty: true };
const crash: Diagnostic = { kind: 'pageerror', stepIndex: 2, message: 'Uncaught Error: 키 •••••• 만료', firstParty: true };
const text = { title: '첫 케이스', steps: '', expected: '', path: '' };
function setup() {
  const id = store.createSite('a', [{ name: 'Local', url: 'http://a/', production: false }]);
  store.addCase(id, null, text.title);
  return { id, env: store.defaultEnv(id)!, caseId: view(id).id };
}
const view = (siteId: number) => store.getSite(siteId).suites[0]!.cases[0]!;
const row = (siteId: number) => store.casesForRun(siteId, null)[0]!;
const outcome = (extra: Partial<CaseRunResult> = {}): CaseRunResult => ({ status: 'passed', summary: '', steps: [], diagnostics: [], durationMs: 1, usage: { inputTokens: 0, outputTokens: 0, llmCalls: 0 }, executionMode: 'cached', ...extra });
function record(s: ReturnType<typeof setup>, extra: Partial<CaseRunResult> = {}) {
  const c = row(s.id);
  const runId = store.createRun(s.env, false, 'm');
  const resultId = store.startResult(runId, c, 'pc', 'cached', { key: 'none', name: '비로그인', memo: '' });
  const base = store.getCache(c, 'pc');
  const { proposed } = store.recordResult({ runId, resultId, caseId: c.id, viewport: 'pc', base, model: null, result: outcome(extra) });
  store.finishRun(runId, 'done');
  return { resultId, proposed };
}
const damage = (value: string) => raw((d) => d.prepare('UPDATE test_cases SET expected_errors_json = ?').run(value));

describe('저장', () => {
  it('규칙을 저장하고 읽고 지운다. 넘기지 않으면 그대로 둔다', () => {
    const s = setup();
    expect(view(s.id)).toMatchObject({ expectedErrors: [], rulesDamaged: false });
    store.updateCase(s.caseId, { ...text, expectedErrors: [deny, { kind: 'console', required: true }] });
    expect(view(s.id).expectedErrors).toEqual([deny, { kind: 'console', required: true }]);
    store.updateCase(s.caseId, { ...text, title: '새 제목' });
    expect(view(s.id)).toMatchObject({ title: '새 제목', expectedErrors: [deny, { kind: 'console', required: true }] });
    store.updateCase(s.caseId, { ...text, expectedErrors: [] });
    expect(view(s.id).expectedErrors).toEqual([]);
  });
  it('틀린 규칙이면 함께 바꾼 내용까지 되돌린다', () => {
    const s = setup();
    expect(() => store.updateCase(s.caseId, { ...text, title: '바뀜', expectedErrors: [{ kind: 'console', status: 403 }] })).toThrow(/HTTP 규칙에만/);
    expect(view(s.id)).toMatchObject({ title: text.title, expectedErrors: [] });
  });
  it.each(['', '{깨짐', 'null', '{}', '[1]', '[{"kind":"http","status":200}]', '[{"kind":"http"},{"kind":"slow","required":true}]'])('손상된 규칙 %j: 앱은 열리고 손상으로 알리며, 제목만 고쳐도 지우지 않는다', (value) => {
    const s = setup();
    damage(value);
    store.close();
    store = new Store(file, () => null);
    expect(view(s.id)).toMatchObject({ expectedErrors: [], rulesDamaged: true });
    store.updateCase(s.caseId, { ...text, title: '제목만' });
    expect(view(s.id).rulesDamaged).toBe(true);
    expect(() => store.exportSpec(s.id)).toThrow(/손상된 케이스.*TC-01/);
    expect(() => store.addExpectedError(record(s, { diagnostics: [denied] }).resultId, 0)).toThrow(/손상/);
    store.updateCase(s.caseId, { ...text, expectedErrors: [] });
    expect(view(s.id).rulesDamaged).toBe(false);
  });
});

describe('리포트에서 추가', () => {
  it('쿼리를 뺀 좁은 규칙을 지금 규칙에 합치고, 지난 결과의 판정은 바꾸지 않는다', () => {
    const s = setup();
    const errorVerdict = { unexpected: 1, reasons: [denied.message], missing: ['HTTP 401'] };
    const { resultId } = record(s, { status: 'failed', diagnostics: [denied, crash, { ...denied, firstParty: false }], errorVerdict });
    store.updateCase(s.caseId, { ...text, expectedErrors: [{ kind: 'http', status: 401 }] });
    expect(store.addExpectedError(resultId, 0)).toEqual({ code: 'TC-01', rule: 'HTTP 403 /api/admin' });
    expect(view(s.id).expectedErrors).toEqual([{ kind: 'http', status: 401 }, deny]);
    expect(store.getResult(resultId)).toMatchObject({ status: 'failed', errorVerdict, registered: [0] });
    expect(store.getResult(resultId).diagnostics[0]).not.toHaveProperty('expected');
    expect(() => store.addExpectedError(resultId, 0)).toThrow(/이미 등록/);
    store.addExpectedError(resultId, 1);
    expect(view(s.id).expectedErrors).toHaveLength(3);
    expect(() => store.addExpectedError(resultId, 2)).toThrow(/등록할 수 없는/);
    expect(() => store.addExpectedError(resultId, 9)).toThrow(/찾을 수 없습니다/);
  });
  it('주소나 항목이 깨진 기록이 섞여 있어도 이유를 알리고, 규칙은 그대로이며, 다른 오류는 등록된다', () => {
    const s = setup();
    store.updateCase(s.caseId, { ...text, expectedErrors: [{ kind: 'http', status: 401 }] });
    const { url: _u, ...noUrl } = denied;
    const { resultId } = record(s, { diagnostics: [noUrl, { ...denied, url: '깨짐' }, null as never, denied] });
    expect(store.getResult(resultId)).toMatchObject({ damaged: true, registered: [] });
    for (const i of [0, 1]) expect(() => store.addExpectedError(resultId, i)).toThrow(/주소.*손상/);
    expect(view(s.id).expectedErrors).toEqual([{ kind: 'http', status: 401 }]);
    const at = store.getResult(resultId).diagnostics.findIndex((d) => d.url === denied.url);
    store.addExpectedError(resultId, at);
    expect(view(s.id).expectedErrors).toEqual([{ kind: 'http', status: 401 }, deny]);
  });
  it('더 넓은 규칙에 이미 맞으면 추가하지 않는다', () => {
    const s = setup();
    const { resultId } = record(s, { diagnostics: [denied] });
    store.updateCase(s.caseId, { ...text, expectedErrors: [{ kind: 'http', status: '4xx' }] });
    expect(() => store.addExpectedError(resultId, 0)).toThrow(/이미 등록/);
  });
  it('삭제된 케이스와 규칙이 가득 찬 케이스에는 추가하지 않는다', () => {
    const s = setup();
    const { resultId } = record(s, { diagnostics: [denied] });
    store.updateCase(s.caseId, { ...text, expectedErrors: Array.from({ length: 20 }, (_, i) => ({ kind: 'http' as const, status: 410 + i })) });
    expect(() => store.addExpectedError(resultId, 0)).toThrow(/20개/);
    expect(view(s.id).expectedErrors).toHaveLength(20);
    store.deleteCase(s.caseId);
    expect(store.getResult(resultId)).toMatchObject({ caseId: null, registered: [] });
    expect(() => store.addExpectedError(resultId, 0)).toThrow(/삭제된 케이스/);
  });
  it('이유 기록이 깨졌거나 없으면 이유만 비운다', () => {
    const s = setup();
    const { resultId } = record(s, { status: 'failed', errorVerdict: { unexpected: 1, reasons: [], missing: [] } });
    for (const value of ['{깨짐', '[]', '{"unexpected":"1"}', null]) {
      raw((d) => d.prepare('UPDATE run_results SET error_verdict_json = ?').run(value));
      expect(store.getResult(resultId)).toMatchObject({ status: 'failed', errorVerdict: null });
    }
  });
});

describe('캐시와 복구 제안', () => {
  const steps = (value: string) => [{ action: 'goto', intent: '진입', relativePath: '/' }, { action: 'click', intent: '클릭', locator: { by: 'text', value } }, { action: 'assert_text_visible', intent: '확인', value: 'x' }] as CachedStep[];
  const heals: CaseRunResult['heals'] = [{ stepIndex: 2, intent: '클릭', beforeLocator: { by: 'text', value: 'a' }, beforeText: '전', afterLocator: { by: 'text', value: 'b' }, afterText: '후', reason: '' }];
  const cache = (id: number, value: string) => ({ version: 1, specHash: specHash(row(id)), steps: steps(value) });
  const healed = (id: number) => ({ executionMode: 'self-healed' as const, heals, proposedCache: cache(id, 'b') });

  it('규칙을 바꿔도 캐시는 그대로 쓴다', () => {
    const s = setup();
    store.saveCache(s.caseId, 'pc', cache(s.id, 'a'));
    store.updateCase(s.caseId, { ...text, expectedErrors: [deny] });
    expect(store.getCache(row(s.id), 'pc')?.steps).toEqual(steps('a'));
    expect(view(s.id).caches[0]).toMatchObject({ ready: true });
  });
  it('검토를 기다리던 제안은 규칙이 바뀌면 수락할 수 없고, 같은 규칙으로 저장하면 남는다', () => {
    const s = setup();
    store.updateCase(s.caseId, { ...text, expectedErrors: [deny] });
    store.saveCache(s.caseId, 'pc', cache(s.id, 'a'));
    expect(record(s, healed(s.id)).proposed).toBe(true);
    store.updateCase(s.caseId, { ...text, expectedErrors: [{ ...deny }] });
    expect(store.pendingHeals()).toHaveLength(1);
    store.updateCase(s.caseId, { ...text, expectedErrors: [{ ...deny, required: true }] });
    expect(store.pendingHeals()).toEqual([]);
    expect(() => store.acceptHeal(s.caseId, 'pc')).toThrow(/검토할 복구 제안이 없습니다/);
    expect(store.getCache(row(s.id), 'pc')?.steps).toEqual(steps('a'));
  });
  it('제안이 남아 있어도 실행할 때의 규칙과 다르면 보이지 않고 수락도 거부한다', () => {
    const s = setup();
    store.saveCache(s.caseId, 'pc', cache(s.id, 'a'));
    const { resultId } = record(s, healed(s.id));
    damage(JSON.stringify([deny]));
    expect([store.pendingHeals(), view(s.id).caches[0]!.heal, store.getResult(resultId).healPending]).toEqual([[], null, false]);
    expect(() => store.acceptHeal(s.caseId, 'pc', resultId)).toThrow(/예상 오류 규칙이 바뀌어/);
  });
  it('실행하는 동안 규칙이 바뀌면 제안을 저장하지 않는다', () => {
    const s = setup();
    store.saveCache(s.caseId, 'pc', cache(s.id, 'a'));
    const c = row(s.id);
    const runId = store.createRun(s.env, false, 'm');
    const resultId = store.startResult(runId, c, 'pc', 'cached', { key: 'none', name: '비로그인', memo: '' });
    store.updateCase(s.caseId, { ...text, expectedErrors: [deny] });
    expect(store.recordResult({ runId, resultId, caseId: c.id, viewport: 'pc', base: cache(s.id, 'a'), model: null, result: outcome(healed(s.id)) }).proposed).toBe(false);
  });
});

describe('회귀 비교', () => {
  it('실행 당시의 expected를 쓰고, 규칙을 나중에 바꿔도 비교가 바뀌지 않는다', () => {
    const s = setup();
    record(s);
    const { resultId } = record(s, { diagnostics: [{ ...denied, expected: true }, crash] });
    const fresh = () => store.getComparison(resultId, null).baseline!.errors;
    expect(fresh()).toMatchObject({ fresh: [1], freshKinds: 1 });
    store.updateCase(s.caseId, { ...text, expectedErrors: [{ kind: 'pageerror' }] });
    expect(fresh()).toMatchObject({ fresh: [1], freshKinds: 1 });
  });
});

describe('qa-spec.md', () => {
  it('내보낸 규칙을 다시 읽고, 줄이 없으면 기존 규칙을 두고, 없음이면 비운다', () => {
    const s = setup();
    store.updateCase(s.caseId, { ...text, expectedErrors: [{ ...deny, required: true }] });
    const md = serializeQaSpec(store.exportSpec(s.id));
    expect(md).toContain('  - 예상 오류: HTTP 403 /api/admin (필수)');
    const load = (body: string) => { store.importSpec(s.id, parseQaSpec(body)); return view(s.id).expectedErrors; };
    expect(load(md.replace(/.*예상 오류.*\n/, ''))).toEqual([{ ...deny, required: true }]);
    expect(load(md.replace('HTTP 403 /api/admin (필수)', '없음'))).toEqual([]);
    expect(load(md)).toEqual([{ ...deny, required: true }]);
    store.importSpec(s.id, parseQaSpec('## 새 그룹\n- TC-50: 새 케이스\n  - 예상 오류: Console "실패"\n- TC-51: 규칙 없음'));
    expect(store.getSite(s.id).suites.at(-1)!.cases.map((c) => c.expectedErrors)).toEqual([[{ kind: 'console', pattern: '실패' }], []]);
    expect(serializeQaSpec(store.exportSpec(s.id)).match(/예상 오류: 없음/g)).toHaveLength(1);
  });
});

describe('v5 마이그레이션', () => {
  const version = () => raw((d) => d.pragma('user_version', { simple: true }));
  it('여러 번 적용해도 규칙과 이유가 그대로다', () => {
    const s = setup();
    store.updateCase(s.caseId, { ...text, expectedErrors: [deny] });
    const { resultId } = record(s, { status: 'failed', errorVerdict: { unexpected: 0, reasons: [], missing: ['x'] } });
    for (let i = 0; i < 2; i++) {
      store.close();
      raw((d) => d.pragma('user_version = 4'));
      store = new Store(file, () => null);
      expect([version(), view(s.id).expectedErrors, store.getResult(resultId).errorVerdict?.missing]).toEqual([6, [deny], ['x']]);
    }
  });
  it('도중에 실패하면 열도 버전도 바뀌지 않고, 고친 뒤 다시 적용된다', () => {
    store.close();
    const db = new DbClient(file);
    try {
      const columns = (table: string) => (db.raw.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name);
      db.raw.exec('ALTER TABLE test_cases DROP COLUMN expected_errors_json; ALTER TABLE run_results DROP COLUMN expected_errors_json; ALTER TABLE run_results RENAME TO moved; PRAGMA user_version = 4');
      expect(() => migrate(db)).toThrow(/run_results/);
      expect([columns('test_cases').includes('expected_errors_json'), db.raw.pragma('user_version', { simple: true })]).toEqual([false, 4]);
      db.raw.exec('ALTER TABLE moved RENAME TO run_results');
      migrate(db);
      expect([columns('test_cases').includes('expected_errors_json'), columns('run_results').includes('error_verdict_json'), db.raw.pragma('user_version', { simple: true })]).toEqual([true, true, 6]);
    } finally { db.close(); }
    store = new Store(file, () => null);
  });
});

describe('오류 판정 설정', () => {
  const put = (value: unknown) => raw((d) => d.prepare("INSERT OR REPLACE INTO app_settings VALUES ('settings', ?)").run(JSON.stringify(value)));
  it('이전 버전의 설정에는 기본값을 쓰고 손상으로 보지 않는다', () => {
    put({ failOnHardErrors: false, headed: false });
    expect(store.readSettings()).toMatchObject({ damaged: false, settings: { failOnHardErrors: false, failOn4xx: true, failOnConsoleError: false } });
  });
  it.each([['failOn4xx', 'false', true], ['failOn4xx', null, true], ['failOnConsoleError', 1, false]])('%s가 %j이면 기본값으로 읽고 손상으로 알린다', (key, value, want) => {
    put({ [key]: value });
    const { settings, damaged } = store.readSettings();
    expect([settings[key as 'failOn4xx'], damaged]).toEqual([want, true]);
  });
});
