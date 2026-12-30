import { extractJsonObjects, schemaError } from './structured.js';
import { LlmError, type JsonSchema } from './types.js';

/** 형식 오류. 한 번 더 요청해 볼 수 있다. */
export class CliFormatError extends LlmError {}

/** 스키마에 맞는 JSON이 정확히 하나일 때만 받아들인다. 없거나 서로 다른 답이 여럿이면 추측하지 않는다. */
export function parseStructured(text: string, schema: JsonSchema): unknown {
  const found = extractJsonObjects(text);
  const errors = found.map((v) => schemaError(v, schema));
  const valid = new Map(found.filter((_, i) => errors[i] === null).map((v) => [JSON.stringify(v), v]));
  if (valid.size === 1) return unescapeAt([...valid.values()][0]);
  if (valid.size > 1) throw new CliFormatError('CLI가 서로 다른 답을 여러 개 보내 해석할 수 없습니다.');
  throw new CliFormatError(`CLI 응답을 정해진 형식으로 해석할 수 없습니다. (${found.length ? errors[0] : 'JSON이 없습니다.'})`);
}

/** 프롬프트에서 \u0040로 바꿔 보낸 골뱅이가 그대로 돌아온 경우 되돌린다. */
export function unescapeAt<T>(value: T): T {
  if (typeof value === 'string') return value.replaceAll('\\u0040', '@') as T;
  if (Array.isArray(value)) return value.map(unescapeAt) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unescapeAt(v)])) as T;
  return value;
}
