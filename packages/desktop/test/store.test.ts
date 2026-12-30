import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_MODELS, type CrawlResult } from '@qa-pilot/core';
import { Store } from '../src/main/db';

let dir: string;
let file: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qa-pilot-store-'));
  file = join(dir, 'test.sqlite');
  store = new Store(file, () => null);
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
const raw = <T>(f: (db: Database.Database) => T): T => { const db = new Database(file); try { return f(db); } finally { db.close(); } };

function site(name = 'a', cases = 1) {
  const id = store.createSite(name, [{ kind: 'local', url: `http://${name}/` }]);
  for (let i = 1; i <= cases; i++) store.addCase(id, null, `${i}번 케이스`);
  return { id, env: store.defaultEnv(id)!, cases: store.casesForRun(id, null) };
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
    store.upsertScan({ title: 'a', origin: 'http://a', finalUrl: 'http://a/', favicon: null, map, stats } satisfies CrawlResult, 'http://a/', 'local');
    expect([store.getScanMap(s.id), store.getSite(s.id).scan]).toEqual([map, { at: expect.any(Number), ...stats }]);
    raw((d) => d.prepare('UPDATE sites SET scan_json = ?').run(value));
    expect([store.getScanMap(s.id), store.getSite(s.id).scan]).toEqual([null, null]);
    expect(store.getSite(s.id).suites[0]!.cases).toHaveLength(1);
  });
});
