import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { safeStorage } from 'electron';
import type { ProviderKind } from '../shared/api';

/** API Key를 OS 암호화(Windows DPAPI)로 감싸 별도 파일에 둔다. 평문은 main 프로세스 밖으로 나가지 않는다. */
export class SecretStore {
  private data: Partial<Record<ProviderKind, string>> = {};
  constructor(private file: string) {
    if (!existsSync(file)) return;
    try {
      this.data = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      this.data = {}; // 손상된 파일은 키를 다시 등록하게 한다
    }
  }
  has(p: ProviderKind) { return !!this.data[p]; }
  async get(p: ProviderKind): Promise<string> {
    const value = this.data[p];
    if (!value) return '';
    try {
      return (await safeStorage.decryptStringAsync(Buffer.from(value, 'base64'))).result;
    } catch {
      throw new Error('저장된 API Key를 해독하지 못했습니다. 설정에서 다시 등록해 주세요.');
    }
  }
  /** 기록과 캐시에서 가릴 값. 해독할 수 없는 키는 건너뛴다. */
  async values(): Promise<string[]> {
    const all = await Promise.all((Object.keys(this.data) as ProviderKind[]).map((p) => this.get(p).catch(() => '')));
    return all.filter(Boolean);
  }
  /** 빈 키는 삭제다. 파일에 쓰지 못하면 메모리의 값도 바꾸지 않는다. */
  async set(p: ProviderKind, key: string) {
    let value: string | undefined;
    if (key) {
      if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error('이 PC에서 암호화 저장을 사용할 수 없어 API Key를 저장하지 않았습니다.');
      value = (await safeStorage.encryptStringAsync(key)).toString('base64');
    }
    // 사본은 기다리는 일이 모두 끝난 뒤에 만든다. 먼저 만들면 그동안 저장된 다른 제공자의 키가 사라진다.
    const next = { ...this.data };
    if (value === undefined) delete next[p]; else next[p] = value;
    writeFileSync(`${this.file}.tmp`, JSON.stringify(next), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
    this.data = next;
  }
}
