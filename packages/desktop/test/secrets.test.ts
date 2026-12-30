import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SecretStore } from '../src/main/secrets';

/** 암호화가 끝나는 때를 테스트가 정한다. hold가 없으면 바로 끝난다. */
const hold = vi.hoisted(() => ({ until: {} as Record<string, Promise<void>> }));
vi.mock('electron', () => ({
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (s: string) => { await hold.until[s]; return Buffer.from(`enc:${s}`); },
    decryptStringAsync: async (b: Buffer) => ({ result: b.toString().replace('enc:', '') }),
  },
}));

let dir: string;
let file: string;
let secrets: SecretStore;
beforeEach(async () => {
  hold.until = {};
  dir = mkdtempSync(join(tmpdir(), 'qa-pilot-secrets-'));
  file = join(dir, 'secrets.json');
  secrets = new SecretStore(file);
  await secrets.set('openai', 'old');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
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
