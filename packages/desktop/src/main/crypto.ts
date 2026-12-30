import { safeStorage } from 'electron';

/** 로그인 세션과 API Key가 함께 쓰는 OS 암호화. */

/** 암호문이 어떤 키로 만들어졌는지를 나타내는 앞 세 글자 */
const tag = (data: Buffer) => data.subarray(0, 3).toString('latin1');
/**
 * 누구나 아는 고정 키로 만든 암호문인지. 키링이 없는 Linux는 고정 키(v10)로 암호화하면서도 사용할 수 있다고 답한다.
 * 평문과 다름없으므로 쓰지 않는다. macOS와 Windows의 v10은 OS가 지키는 키다.
 */
export const isWeak = (data: Buffer): boolean => process.platform === 'linux' && tag(data) === 'v10';

/** OS가 지키는 키로 암호화한다. 그럴 수 없으면 null이다. */
export async function encrypt(text: string): Promise<Buffer | null> {
  try {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) return null;
    if (process.platform === 'linux' && ['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend())) return null;
    const data = await safeStorage.encryptStringAsync(text);
    return isWeak(data) ? null : data;
  } catch {
    return null;
  }
}
/** 암호화하고 되돌리는 것까지 되는지 */
export async function canEncrypt(): Promise<boolean> {
  const data = await encrypt('확인');
  return !!data && (await safeStorage.decryptStringAsync(data).then((r) => r.result, () => null)) === '확인';
}

/** locked: 암호화한 키를 지금 얻지 못함(잠금이 풀리면 읽힐 수 있음). damaged: 키는 있는데 내용이 맞지 않음 */
export async function decrypt(data: Buffer): Promise<{ text: string } | { problem: 'locked' | 'damaged' }> {
  try {
    return { text: (await safeStorage.decryptStringAsync(data)).result };
  } catch (e) {
    const probe = await encrypt('확인');
    const otherKey = !!probe && /^v\d\d$/.test(tag(data)) && /^v\d\d$/.test(tag(probe)) && tag(data) !== tag(probe);
    return { problem: !probe || otherKey || /temporarily unavailable/.test((e as Error).message) ? 'locked' : 'damaged' };
  }
}
