import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { ProviderKind } from '../shared/api';
import { decrypt, encrypt, isWeak } from './crypto';

/** API Key를 OS 암호화로 감싸 별도 파일에 둔다. 평문은 main 프로세스 밖으로 나가지 않는다. */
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
  /** 쓸 수 있는 키가 저장돼 있는지 */
  has(p: ProviderKind) { return !!this.data[p] && !this.weak(p); }
  /** 키링이 없는 Linux에서 이전 버전이 고정 키로 저장한 것인지. 평문과 다름없어 쓰지 않지만, 사용자가 지우거나 다시 등록할 때까지 그대로 둔다. */
  weak(p: ProviderKind): boolean { const value = this.data[p]; return !!value && isWeak(Buffer.from(value, 'base64')); }
  async get(p: ProviderKind): Promise<string> {
    const value = this.data[p];
    if (!value) return '';
    if (this.weak(p)) throw new Error('저장된 API Key가 이 PC의 키링으로 보호되지 않아 쓰지 않았습니다. 설정에서 키를 삭제하거나, 키링을 켠 뒤 다시 등록해 주세요.');
    const opened = await decrypt(Buffer.from(value, 'base64'));
    if ('text' in opened) return opened.text;
    throw new Error(opened.problem === 'locked' ? 'OS의 암호화 저장소(키체인·키링)를 지금 사용할 수 없어 저장된 API Key를 열지 못했습니다. 키는 지우지 않았습니다. 잠금을 풀고 앱을 다시 시작해 주세요.' : '저장된 API Key를 해독하지 못했습니다. 설정에서 다시 등록해 주세요.');
  }
  /** 기록과 캐시에서 가릴 값. 해독할 수 없는 키는 건너뛴다. */
  async values(): Promise<string[]> { return (await this.scan()).values; }
  /** unread는 저장돼 있지만 열지 못한 키의 수다. */
  async scan(): Promise<{ values: string[]; unread: number }> {
    const saved = (Object.keys(this.data) as ProviderKind[]).filter((p) => this.data[p]);
    const values = (await Promise.all(saved.map((p) => this.get(p).catch(() => '')))).filter(Boolean);
    return { values, unread: saved.length - values.length };
  }
  /** 빈 키는 삭제다. 파일에 쓰지 못하면 메모리의 값도 바꾸지 않는다. */
  async set(p: ProviderKind, key: string) {
    let value: string | undefined;
    if (key) {
      value = (await encrypt(key))?.toString('base64');
      if (value === undefined) throw new Error('이 PC에서 암호화 저장을 사용할 수 없어 API Key를 저장하지 않았습니다. OS의 키체인·키링을 켜고 앱을 다시 시작해 주세요.');
    }
    // 사본은 기다리는 일이 모두 끝난 뒤에 만든다. 먼저 만들면 그동안 저장된 다른 제공자의 키가 사라진다.
    const next = { ...this.data };
    if (value === undefined) delete next[p]; else next[p] = value;
    writeFileSync(`${this.file}.tmp`, JSON.stringify(next), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
    this.data = next;
  }
}
