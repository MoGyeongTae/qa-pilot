import { readdirSync, rmdirSync, rmSync, statSync, type Stats } from 'node:fs';

/** 파일 오류의 원문에는 사용자 폴더의 경로가 들어 있어 코드만 쓴다. */
export const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code ?? '알 수 없는 오류';
/** 없으면 null, 확인할 수 없으면 오류를 돌려준다. */
export function stat(file: string): Stats | Error | null {
  try { return statSync(file); } catch (e) { return codeOf(e) === 'ENOENT' ? null : (e as Error); }
}
export function list(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}
/** 지웠거나 원래 없으면 null, 아니면 오류 코드 */
export function remove(path: string): string | null {
  try { rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); return null; } catch (e) { return codeOf(e); }
}
/** 빈 폴더만 지운다. */
export function removeDir(dir: string): string | null {
  try { rmdirSync(dir); return null; } catch (e) { return codeOf(e) === 'ENOENT' ? null : codeOf(e); }
}
/** 이름이 숫자인 하위 폴더 가운데 가장 큰 수. 없으면 0 */
export const maxNumber = (dir: string): number => Math.max(0, ...list(dir).filter((s) => /^[1-9]\d{0,14}$/.test(s)).map(Number));
