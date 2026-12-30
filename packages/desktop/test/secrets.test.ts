import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SecretStore } from '../src/main/secrets';

/** 암호화가 끝나는 때를 테스트가 정한다. hold가 없으면 바로 끝난다. */
const hold = vi.hoisted(() => ({ until: {} as Record<string, Promise<void>>, tag: 'enc:', backend: 'gnome_libsecret', locked: false }));
vi.mock('electron', () => ({
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (s: string) => { await hold.until[s]; if (hold.locked) throw new Error('locked'); return Buffer.from(`${hold.tag}${s}`); },
    decryptStringAsync: async (b: Buffer) => { if (hold.locked || !b.toString().startsWith(hold.tag)) throw new Error('bad'); return { result: b.toString().replace(hold.tag, '') }; },
    getSelectedStorageBackend: () => hold.backend,
  },
}));

let dir: string;
let file: string;
let secrets: SecretStore;
beforeEach(async () => {
  Object.assign(hold, { until: {}, tag: 'enc:', backend: 'gnome_libsecret', locked: false });
  dir = mkdtempSync(join(tmpdir(), 'qa-pilot-secrets-'));
  file = join(dir, 'secrets.json');
  secrets = new SecretStore(file);
  await secrets.set('openai', 'old');
});
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });
const both = async (s: SecretStore) => [await s.get('openai'), await s.get('anthropic')];

describe('SecretStore.set', () => {
  /** 임시 파일 자리에 폴더가 있으면 쓸 수 없다. */
  const block = () => mkdirSync(`${file}.tmp`);
  it.each([['추가', 'anthropic', 'new'], ['교체', 'openai', 'new'], ['삭제', 'openai', '']] as const)('%s를 파일에 쓰지 못하면 메모리와 파일이 그대로다', async (_name, provider, key) => {
    const before = readFileSync(file, 'utf8');
    block();
    await expect(secrets.set(provider, key)).rejects.toThrow();
    expect(await both(secrets)).toEqual(['old', '']);
    expect([secrets.has('openai'), secrets.has('anthropic'), await secrets.values()]).toEqual([true, false, ['old']]);
    expect(readFileSync(file, 'utf8')).toBe(before);
    rmSync(`${file}.tmp`, { recursive: true });
    await secrets.set(provider, key);
    expect(await secrets.get(provider)).toBe(key);
  });
  it('두 제공자의 키를 동시에 저장해도 둘 다 남는다', async () => {
    let finish!: () => void;
    hold.until.slow = new Promise((r) => { finish = r; });
    const slow = secrets.set('openai', 'slow');
    await secrets.set('anthropic', 'fast');
    expect(await both(secrets)).toEqual(['old', 'fast']);
    finish();
    await slow;
    expect(await both(secrets)).toEqual(['slow', 'fast']);
    expect(await both(new SecretStore(file))).toEqual(['slow', 'fast']);
  });
  it('암호화하는 동안 다른 키를 지워도 되살아나지 않는다', async () => {
    let finish!: () => void;
    hold.until.slow = new Promise((r) => { finish = r; });
    const slow = secrets.set('anthropic', 'slow');
    await secrets.set('openai', '');
    finish();
    await slow;
    expect(await both(new SecretStore(file))).toEqual(['', 'slow']);
  });
});

describe('Linux의 키링', () => {
  const linux = () => vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
  const stored = (tag: string) => writeFileSync(file, JSON.stringify({ openai: Buffer.from(`${tag}old`).toString('base64') }));

  it.each([['키링이 없음', 'v10', 'basic_text'], ['저장소를 알 수 없음', 'v11', 'unknown'], ['키링은 있다는데 고정 키로 암호화함', 'v10', 'gnome_libsecret']])('%s: 새 키를 저장하지 않고, 있던 키는 그대로 둔다', async (_name, tag, backend) => {
    linux();
    Object.assign(hold, { tag, backend });
    const before = readFileSync(file, 'utf8');
    await expect(secrets.set('anthropic', 'new')).rejects.toThrow(/API Key를 저장하지 않았습니다.*키링/);
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(secrets.has('anthropic')).toBe(false);
  });
  it('이미 고정 키로 저장된 키는 쓰지 않고 알리며, 지우지 않는다. 사용자가 지우거나 다시 등록할 수 있다', async () => {
    linux();
    stored('v10');
    hold.tag = 'v10';
    const before = readFileSync(file, 'utf8');
    const s = new SecretStore(file);
    expect([s.has('openai'), s.weak('openai'), await s.values()]).toEqual([false, true, []]);
    await expect(s.get('openai')).rejects.toThrow(/키링으로 보호되지 않아 쓰지 않았습니다/);
    expect(readFileSync(file, 'utf8')).toBe(before);
    hold.tag = 'v11';
    await s.set('openai', 'safe');
    expect([s.has('openai'), s.weak('openai'), await s.get('openai')]).toEqual([true, false, 'safe']);
    await s.set('openai', '');
    expect(readFileSync(file, 'utf8')).toBe('{}');
  });
  it('키링이 잠시 잠긴 것은 약한 키나 손상과 구분하고, 풀리면 그대로 읽는다', async () => {
    linux();
    stored('v11');
    Object.assign(hold, { tag: 'v11', locked: true });
    const s = new SecretStore(file);
    expect([s.has('openai'), s.weak('openai')]).toEqual([true, false]);
    await expect(s.get('openai')).rejects.toThrow(/지금 사용할 수 없어.*지우지 않았습니다/);
    hold.locked = false;
    expect(await s.get('openai')).toBe('old');
  });
  it.each(['win32', 'darwin'])('%s의 v10은 OS가 지키는 키라 그대로 읽는다', async (os) => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue(os as never);
    stored('v10');
    hold.tag = 'v10';
    const s = new SecretStore(file);
    expect([s.has('openai'), s.weak('openai'), await s.get('openai')]).toEqual([true, false, 'old']);
  });
});
