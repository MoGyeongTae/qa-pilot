import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { describe, expect, it, vi } from 'vitest';
import { crawlSite, openLoginSession, parseStorageState, type StorageState } from '../src/index.js';
import { dir, FakeLlm, pass, run, site } from './helpers.js';

const cookie = { name: 'auth', value: '1', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' as const };
const state = (): StorageState => ({ cookies: [cookie], origins: [{ origin: site.url, localStorage: [{ name: 'memo', value: '메모리에서 온 값' }] }] });
const seesMine = () => new FakeLlm((s) => (s.includes('내 정보') ? pass : ['finish', { verdict: 'blocked', summary: '로그인 필요' }]));

describe('메모리의 로그인 상태', () => {
  it('AI 실행과 캐시 실행이 파일 없이 쿠키를 쓰고, 넘긴 객체를 바꾸지 않는다', async () => {
    const mine = state();
    const testCase = { code: 'TC-01', title: '내 정보가 보인다', steps: '', expected: '', path: '/' };
    const llm = new FakeLlm((_s, t) => (t === 1 ? ['navigate', { path: '/mypage' }] : ['finish', { verdict: 'pass', summary: '확인함', assertions: [{ type: 'text_visible', value: '내 정보' }] }]));
    const first = await run(llm, '', { testCase, storageState: mine });
    expect(first).toMatchObject({ status: 'passed', executionMode: 'ai' });
    expect(first.cache).toBeDefined();
    const none = new FakeLlm(() => { throw new Error('AI를 부르면 안 된다'); });
    expect(await run(none, '', { testCase, cache: first.cache!, storageState: mine })).toMatchObject({ status: 'passed', executionMode: 'cached' });
    expect((await run(none, '', { testCase, cache: first.cache! })).status).toBe('failed');
    expect(mine).toEqual(state());
  });
  it('파일 경로와 함께 주면 메모리의 것을 쓴다', async () => {
    expect((await run(seesMine(), '/mypage', { storageState: state(), storageStatePath: join(dir, 'none.json') })).status).toBe('passed');
  });
  it('크롤러도 로그인한 화면을 본다', async () => {
    const options = { url: `${site.url}/mypage`, maxDepth: 0 };
    expect((await crawlSite({ ...options, storageState: state() })).title).toBe('마이페이지');
    await expect(crawlSite(options)).rejects.toThrow('HTTP 401');
  });
  it('로그인 창은 기존 상태로 열리고, 쿠키와 localStorage를 save로만 넘기며 파일을 만들지 않는다', async () => {
    const files = readdirSync(dir, { recursive: true }).length;
    const save = vi.fn(async (_s: StorageState) => {});
    const s = await openLoginSession(`${site.url}/mypage`, { state: state(), save }, { headless: true });
    await s.save();
    expect(await s.done).toEqual({ saved: true });
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0]![0]).toMatchObject(state());
    expect(parseStorageState(JSON.parse(JSON.stringify(save.mock.calls[0]![0])))).not.toBeNull();
    expect(readdirSync(dir, { recursive: true })).toHaveLength(files);
  });
  it('취소하면 저장하지 않고, 저장이 실패하면 이유를 알린다', async () => {
    const save = vi.fn(async () => { throw new Error('저장 거부'); });
    const a = await openLoginSession(site.url, { save }, { headless: true });
    await a.cancel();
    expect(await a.done).toEqual({ saved: false });
    expect(save).not.toHaveBeenCalled();
    const b = await openLoginSession(site.url, { save }, { headless: true });
    await expect(b.save()).rejects.toThrow('저장 거부');
    expect(await b.done).toEqual({ saved: false, error: '저장 거부' });
  });
  it.each([['창을 닫음', false], ['브라우저가 꺼짐', true]])('%s: 저장하되, saveOnClose가 false면 완료를 눌렀을 때만 저장한다', async (_name, quit) => {
    const launch = vi.spyOn(chromium, 'launch');
    const save = vi.fn(async () => {});
    const open = async (saveOnClose?: boolean) => {
      const s = await openLoginSession(site.url, { save, ...(saveOnClose === undefined ? {} : { saveOnClose }) }, { headless: true });
      const browser = (await launch.mock.results.at(-1)!.value) as Awaited<ReturnType<typeof chromium.launch>>;
      return { s, close: () => (quit ? browser.close() : browser.contexts()[0]!.pages()[0]!.close()) };
    };
    try {
      const kept = await open(false);
      await kept.close();
      expect(await kept.s.done).toEqual({ saved: false });
      expect(save).not.toHaveBeenCalled();
      const finished = await open(false);
      await finished.s.save();
      expect(await finished.s.done).toEqual({ saved: true });
      expect(save).toHaveBeenCalledOnce();
      if (quit) return; // 꺼진 브라우저에서는 마지막으로 읽어 둔 상태만 저장할 수 있어 시점에 따라 다르다
      const usual = await open();
      await usual.close();
      expect(await usual.s.done).toEqual({ saved: true });
      expect(save).toHaveBeenCalledTimes(2);
    } finally {
      launch.mockRestore();
    }
  });
  it('새 탭을 만들지 못하면 브라우저를 닫고 이유를 알린다', async () => {
    const original = chromium.launch.bind(chromium);
    let browser: Awaited<ReturnType<typeof original>> | undefined;
    const launch = vi.spyOn(chromium, 'launch').mockImplementation(async (o) => {
      const b = (browser = await original(o));
      const newContext = b.newContext.bind(b);
      vi.spyOn(b, 'newContext').mockImplementation(async (c) => {
        const context = await newContext(c);
        vi.spyOn(context, 'newPage').mockRejectedValue(new Error('탭을 만들지 못함'));
        return context;
      });
      return b;
    });
    try {
      await expect(openLoginSession(site.url, { save: async () => {} }, { headless: true })).rejects.toThrow('탭을 만들지 못함');
      expect(browser!.isConnected()).toBe(false);
    } finally {
      launch.mockRestore();
      await browser?.close();
    }
  });
  it('브라우저가 상태를 거부해도 저장된 값을 오류에 넣지 않는다', async () => {
    const bad = { cookies: [], origins: [{ origin: 'SECRET-ORIGIN', localStorage: [{ name: 'a', value: 'SECRET-VALUE' }] }] } as StorageState;
    const r = await run(new FakeLlm(() => pass), '/', { storageState: bad });
    expect(r.status).toBe('error');
    expect(JSON.stringify(r)).not.toContain('SECRET');
    for (const f of [() => crawlSite({ url: site.url, storageState: bad }), () => openLoginSession(site.url, { state: bad, save: async () => {} }, { headless: true })]) {
      const message = await f().then(() => '', (e: Error) => e.message);
      expect(message).toMatch(/storage state/);
      expect(message).not.toContain('SECRET');
    }
  });
});

describe('parseStorageState', () => {
  it('정상인 상태는 모르는 항목까지 그대로 돌려준다. 빈 세션도 정상이다', () => {
    for (const ok of [{ cookies: [], origins: [] }, { cookies: [{ ...cookie, partitionKey: 'k' }], origins: [{ origin: 'https://a.example', localStorage: [], indexedDB: [{ name: 'd' }] }], later: 1 }]) expect(parseStorageState(ok)).toBe(ok);
  });
  it.each([
    ['null', null], ['배열', []], ['문자열', 'x'], ['빈 객체', {}], ['cookies가 없음', { origins: [] }], ['origins가 없음', { cookies: [] }], ['cookies가 객체', { cookies: {}, origins: [] }], ['origins가 null', { cookies: [], origins: null }],
    ['쿠키가 null', { cookies: [null], origins: [] }], ['쿠키 값이 숫자', { cookies: [{ ...cookie, value: 1 }], origins: [] }], ['쿠키에 도메인이 없음', { cookies: [{ ...cookie, domain: '' }], origins: [] }], ['쿠키 만료가 문자열', { cookies: [{ ...cookie, expires: '1' }], origins: [] }],
    ['쿠키 만료가 무한대로 읽힘', JSON.parse(JSON.stringify({ cookies: [cookie], origins: [] }).replace('"expires":-1', '"expires":1e999'))], ['쿠키 만료가 NaN', { cookies: [{ ...cookie, expires: NaN }], origins: [] }],
    ['모르는 sameSite', { cookies: [{ ...cookie, sameSite: 'x' }], origins: [] }], ['origin이 주소가 아님', { cookies: [], origins: [{ origin: 'x', localStorage: [] }] }], ['localStorage가 없음', { cookies: [], origins: [{ origin: 'https://a.example' }] }],
    ['localStorage 값이 숫자', { cookies: [], origins: [{ origin: 'https://a.example', localStorage: [{ name: 'a', value: 1 }] }] }],
  ])('%s: 받지 않는다', (_name, value) => { expect(parseStorageState(value)).toBeNull(); });
});

it('core는 Electron에 기대지 않는다', async () => {
  const { readFileSync } = await import('node:fs');
  const root = join(import.meta.dirname, '..');
  expect(existsSync(join(root, 'src'))).toBe(true);
  for (const f of readdirSync(join(root, 'src'), { recursive: true, encoding: 'utf8' }).filter((x) => x.endsWith('.ts'))) expect(readFileSync(join(root, 'src', f), 'utf8'), f).not.toMatch(/from 'electron|import\('electron/);
  expect(readFileSync(join(root, 'package.json'), 'utf8')).not.toContain('electron');
});
