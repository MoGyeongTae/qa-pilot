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

export const sleep = (ms: number, signal?: AbortSignal) => withAbort(new Promise<void>((r) => setTimeout(r, ms)), signal);
