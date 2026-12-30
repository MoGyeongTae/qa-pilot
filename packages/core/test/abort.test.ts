import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AbortedError, raceTimeout, sleep } from '../src/abort.js';

const unhandled = vi.fn();
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); process.on('unhandledRejection', unhandled); });
afterEach(async () => {
  await new Promise((r) => setImmediate(r)); // 처리되지 않은 거절은 다음 차례에 알려진다
  process.off('unhandledRejection', unhandled);
  vi.useRealTimers();
  expect(unhandled).not.toHaveBeenCalled();
});
const never = () => new Promise<never>(() => {});

describe('sleep', () => {
  it('시간이 지나면 끝난다', async () => {
    const p = sleep(100);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    await expect(p).resolves.toBeUndefined();
  });
  it('취소하면 그 이유로 거절하고 타이머를 남기지 않는다', async () => {
    const abort = new AbortController();
    const p = sleep(60_000, abort.signal);
    abort.abort(new AbortedError('timeout'));
    await expect(p).rejects.toMatchObject({ reason: 'timeout' });
    expect(vi.getTimerCount()).toBe(0);
  });
  it('이미 취소되었으면 바로 거절하고 타이머를 남기지 않는다', async () => {
    await expect(sleep(60_000, AbortSignal.abort())).rejects.toMatchObject({ reason: 'cancelled' });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('raceTimeout', () => {
  it('먼저 끝나면 그 값을 주고 타이머를 없앤다', async () => {
    await expect(raceTimeout(Promise.resolve(1), 5000, 'late')).resolves.toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('먼저 거절되면 그대로 거절하고 타이머를 없앤다', async () => {
    await expect(raceTimeout(Promise.reject(new Error('실패')), 5000, 'late')).rejects.toThrow('실패');
    expect(vi.getTimerCount()).toBe(0);
  });
  it('시간이 지나면 fallback을 주고, 나중에 온 거절은 무시한다', async () => {
    let reject!: (e: Error) => void;
    const p = raceTimeout(new Promise((_, r) => { reject = r; }), 100, 'late');
    await vi.advanceTimersByTimeAsync(100);
    await expect(p).resolves.toBe('late');
    reject(new Error('늦은 실패'));
    expect(vi.getTimerCount()).toBe(0);
  });
  it('취소하면 타이머를 없애고 거절하며, 그 뒤의 거절은 무시한다', async () => {
    const abort = new AbortController();
    let reject!: (e: Error) => void;
    const waiting = [raceTimeout(never(), 60_000, null, abort.signal), raceTimeout(new Promise((_, r) => { reject = r; }), 60_000, null, abort.signal)];
    abort.abort(new AbortedError('cancelled'));
    for (const p of waiting) await expect(p).rejects.toMatchObject({ reason: 'cancelled' });
    reject(new Error('늦은 실패'));
    expect(vi.getTimerCount()).toBe(0);
    await expect(raceTimeout(Promise.reject(new Error('무시')), 60_000, null, abort.signal)).rejects.toBeInstanceOf(AbortedError);
    expect(vi.getTimerCount()).toBe(0);
  });
});
