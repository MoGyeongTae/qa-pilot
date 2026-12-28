import { LlmError, type JsonSchema, type ToolDef } from './types.js';

/** 형식 오류. 한 번 더 요청해 볼 수 있다. */
export class CliFormatError extends LlmError {}

/** 설명이나 코드펜스가 섞인 글에서 최상위 JSON 객체를 모두 찾는다. */
export function extractJsonObjects(text: string): unknown[] {
  const found: unknown[] = [];
  let attempts = 0;
  for (let start = text.indexOf('{'); start >= 0 && attempts++ < 500; ) {
    const end = matchingBrace(text, start);
    let next = start + 1;
    if (end > 0) {
      try {
        found.push(JSON.parse(text.slice(start, end + 1)));
        next = end + 1;
      } catch {
        /* JSON이 아닌 중괄호. 다음 위치에서 다시 찾는다. */
      }
    }
    start = text.indexOf('{', next);
  }
  return found;
}

function matchingBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i;
  }
  return -1;
}

/** 이 프로젝트의 스키마가 쓰는 범위만 지원하는 검사기. 문제가 없으면 null. */
export function schemaError(value: unknown, schema: JsonSchema, at = '응답'): string | null {
  const s = schema as { type?: string; enum?: unknown[]; required?: string[]; properties?: Record<string, JsonSchema>; additionalProperties?: boolean; items?: JsonSchema; minItems?: number; maxItems?: number };
  const type = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  if (s.type && !(s.type === type || (s.type === 'integer' && Number.isInteger(value)))) return `${at}: ${s.type}이어야 합니다.`;
  if (s.enum && !s.enum.includes(value)) return `${at}: 허용되지 않은 값입니다.`;
  if (type === 'object') {
    const o = value as Record<string, unknown>;
    for (const k of s.required ?? []) if (!Object.hasOwn(o, k)) return `${at}.${k}: 값이 없습니다.`;
    for (const [k, v] of Object.entries(o)) {
      const p = s.properties && Object.hasOwn(s.properties, k) ? s.properties[k] : undefined;
      if (!p) {
        if (s.additionalProperties === false) return `${at}: 알 수 없는 항목이 있습니다.`;
        continue;
      }
      const e = schemaError(v, p, `${at}.${k}`);
      if (e) return e;
    }
  }
  if (type === 'array') {
    const a = value as unknown[];
    if (a.length < (s.minItems ?? 0) || a.length > (s.maxItems ?? Infinity)) return `${at}: 항목 수가 맞지 않습니다.`;
    for (const [i, v] of a.entries()) {
      const e = s.items ? schemaError(v, s.items, `${at}[${i}]`) : null;
      if (e) return e;
    }
  }
  return null;
}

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

export function toolCallSchema(tools: ToolDef[]): JsonSchema {
  return {
    type: 'object', additionalProperties: false, required: ['tool_calls'],
    properties: {
      tool_calls: {
        type: 'array', minItems: 1, maxItems: 10,
        // 인자의 세부 검증은 실행기가 하고, 틀리면 모델에게 이유를 돌려준다 (API 방식과 같다).
        items: { type: 'object', additionalProperties: false, required: ['name', 'args'], properties: { name: { type: 'string', enum: tools.map((t) => t.name) }, args: { type: 'object' } } },
      },
    },
  };
}
