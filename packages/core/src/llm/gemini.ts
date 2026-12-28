import { checkBaseUrl, parseArgs, postJson } from './http.js';
import { LlmError, type LlmConfig, type LlmProvider, type LlmRequest, type LlmResponse } from './types.js';

/**
 * Gemini Interactions API (Google이 권장하는 기본 API)를 무상태(store:false)로 사용한다.
 * 문서: https://aistudio.google.com/docs/function-calling#stateless-function-calling
 */
export function buildGeminiBody(model: string, req: LlmRequest): Record<string, unknown> {
  const input: unknown[] = [];
  for (const m of req.messages) {
    if (m.role === 'user') input.push({ type: 'user_input', content: [{ type: 'text', text: m.text }] });
    else if (m.role === 'assistant') input.push(...(m.raw as unknown[])); // thought 서명을 포함한 steps 원본
    else
      for (const r of m.results) {
        input.push({
          type: 'function_result',
          name: r.name,
          call_id: r.callId,
          ...(r.isError ? { is_error: true } : {}),
          result: [
            { type: 'text', text: r.text },
            ...(r.image ? [{ type: 'image', mime_type: r.image.mediaType, data: r.image.base64 }] : []),
          ],
        });
      }
  }
  return {
    model,
    store: false,
    system_instruction: req.system,
    input,
    ...(req.tools ? { tools: req.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters })) } : {}),
    ...(req.jsonSchema ? { response_format: { type: 'text', mime_type: 'application/json', schema: req.jsonSchema.schema } } : {}),
    generation_config: { max_output_tokens: req.maxTokens ?? 16_000 },
  };
}

export function parseGeminiResponse(json: any): LlmResponse {
  const steps: any[] = Array.isArray(json?.steps) ? json.steps : [];
  if (json?.status === 'failed' || json?.status === 'cancelled') throw new LlmError('Gemini 요청이 완료되지 않았습니다.');
  const complete = json?.status === 'completed' || json?.status === 'requires_action';
  const toolCalls = complete
    ? steps.filter((s) => s.type === 'function_call').map((s) => ({ id: String(s.id), name: String(s.name), args: parseArgs(s.arguments) }))
    : [];
  const text = steps
    .filter((s) => s.type === 'model_output')
    .flatMap((s) => (Array.isArray(s.content) ? s.content : []))
    .map((c) => (c.type === 'text' ? String(c.text ?? '') : ''))
    .join('');
  return {
    text,
    toolCalls,
    stop: toolCalls.length ? 'tool' : complete ? 'end' : 'length',
    usage: {
      inputTokens: json?.usage?.total_input_tokens ?? 0,
      outputTokens: (json?.usage?.total_output_tokens ?? 0) + (json?.usage?.total_thought_tokens ?? 0),
    },
    raw: steps,
  };
}

export class GeminiProvider implements LlmProvider {
  readonly kind = 'gemini';
  readonly model: string;
  private url: string;
  constructor(private config: LlmConfig) {
    this.model = config.model;
    this.url = `${checkBaseUrl(config.baseUrl || 'https://generativelanguage.googleapis.com/v1beta')}/interactions`;
  }
  async complete(req: LlmRequest): Promise<LlmResponse> {
    return parseGeminiResponse(await postJson(this.url, { 'x-goog-api-key': this.config.apiKey }, buildGeminiBody(this.model, req), this.config, req.signal));
  }
}
