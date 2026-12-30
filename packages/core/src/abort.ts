export class AbortedError extends Error {
  constructor(readonly reason: 'cancelled' | 'timeout') {
    super(reason === 'timeout' ? '제한 시간을 초과했습니다.' : '사용자가 취소했습니다.');
    this.name = 'AbortedError';
  }
}

export function abortReason(signal: AbortSignal): AbortedError {
  return signal.reason instanceof AbortedError ? signal.reason : new AbortedError('cancelled');
}

/** 취소 신호가 오면 진행 중인 작업을 기다리지 않고 즉시 거절한다. */
export function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** 취소되면 타이머도 함께 없앤다. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  return withAbort(new Promise<void>((r) => { timer = setTimeout(r, ms); }), signal).finally(() => clearTimeout(timer));
}

/**
 * promise가 ms 안에 끝나지 않으면 fallback으로 끝낸다. 먼저 거절되면 그대로 거절하고, 시간이 지난 뒤의 거절은 무시한다.
 * 어느 쪽으로 끝나든 타이머를 남기지 않는다.
 */
export function raceTimeout<T, F>(promise: Promise<T>, ms: number, fallback: F, signal?: AbortSignal): Promise<T | F> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<F>((r) => { timer = setTimeout(() => r(fallback), ms); });
  return withAbort(Promise.race([promise, limit]), signal).finally(() => clearTimeout(timer));
}
