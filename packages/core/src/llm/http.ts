import { abortReason, sleep } from '../abort.js';
import { redactText, truncate } from '../redact.js';
import { isLocalHost } from '../url.js';
import { LlmError, type LlmConfig } from './types.js';

/** 키가 평문으로 새지 않도록 https만 허용한다. 로컬/사설망(Ollama 등)은 http도 허용한다. */
export function checkBaseUrl(baseUrl: string): string {
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new LlmError('API 주소(Base URL) 형식이 올바르지 않습니다.');
  }
  if (u.username || u.password) throw new LlmError('API 주소에 계정 정보를 넣을 수 없습니다.');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocalHost(u.hostname))) {
    throw new LlmError('API 주소는 https여야 합니다. (로컬·사설망 주소만 http 허용)');
  }
  return baseUrl.replace(/\/+$/, '');
}

export function explainStatus(status: number | undefined, detail: string, apiKey: string): LlmError {
  let safe = detail;
  if (apiKey) safe = safe.split(apiKey).join('••••');
  safe = truncate(redactText(safe), 300);
  const hint =
    status === 401 || status === 403 ? 'API Key가 올바르지 않거나 권한이 없습니다.'
    : status === 404 ? '모델 이름 또는 API 주소를 찾을 수 없습니다.'
    : status === 429 ? '요청 한도를 초과했습니다. 잠시 후 다시 시도해 주세요.'
    : status !== undefined && status >= 500 ? 'AI 서버에 일시적인 오류가 있습니다.'
    : 'AI 요청이 실패했습니다.';
  return new LlmError(`${hint}${status ? ` (HTTP ${status})` : ''}${safe ? ` ${safe}` : ''}`, status);
}

export async function postJson(url: string, headers: Record<string, string>, body: unknown, config: LlmConfig, signal?: AbortSignal): Promise<any> {
  const retries = config.maxRetries ?? 2;
  for (let attempt = 0; ; attempt++) {
    const timeout = AbortSignal.timeout(config.timeoutMs ?? 120_000);
    let status: number | undefined;
    let detail = '';
    let retryAfter = 0;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        redirect: 'error', // 인증 헤더가 다른 서버로 넘어가지 않게 한다
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const text = await res.text();
      if (res.ok) {
        try {
          return JSON.parse(text);
        } catch {
          throw new LlmError('AI 서버가 JSON이 아닌 응답을 보냈습니다. API 주소를 확인해 주세요.');
        }
      }
      status = res.status;
      detail = text;
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string } | string };
        detail = (typeof parsed.error === 'string' ? parsed.error : parsed.error?.message) ?? text;
      } catch {
        /* 원문 사용 */
      }
      retryAfter = Number(res.headers.get('retry-after')) * 1000 || 0;
    } catch (e) {
      if (signal?.aborted) throw abortReason(signal);
      if (e instanceof LlmError) throw e;
      detail = timeout.aborted ? '응답 시간이 초과되었습니다.' : `연결 실패: ${((e as Error).cause as Error | undefined)?.message ?? (e as Error).message}`;
      if (timeout.aborted) throw explainStatus(undefined, detail, config.apiKey);
    }
    const retryable = status === undefined || status === 408 || status === 429 || status >= 500;
    if (!retryable || attempt >= retries) throw explainStatus(status, detail, config.apiKey);
    await sleep(Math.min(retryAfter || 500 * 2 ** attempt, 20_000), signal);
  }
}

export function parseArgs(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      /* 아래에서 빈 객체 → 도구 인자 검증이 오류로 돌려준다 */
    }
  }
  return {};
}
