import { checkBaseUrl, parseArgs, postJson } from './http.js';
import { LlmError, type LlmConfig, type LlmProvider, type LlmRequest, type LlmResponse, type OpenAiApiStyle } from './types.js';

const dataUrl = (i: { mediaType: string; base64: string }) => `data:${i.mediaType};base64,${i.base64}`;

/** Responses API. 최신 OpenAI 모델은 도구 호출에 이 API를 요구한다. */
export function buildResponsesBody(model: string, req: LlmRequest): Record<string, unknown> {
  const input: unknown[] = [];
  for (const m of req.messages) {
    if (m.role === 'user') input.push({ role: 'user', content: m.text });
    else if (m.role === 'assistant') input.push(...(m.raw as unknown[])); // 암호화된 reasoning 항목 포함
    else
      for (const r of m.results) {
        input.push({
          type: 'function_call_output',
          call_id: r.callId,
          output: r.image
            ? [{ type: 'input_text', text: r.text }, { type: 'input_image', image_url: dataUrl(r.image), detail: 'auto' }]
            : r.text,
        });
      }
  }
  return {
    model,
    store: false,
    instructions: req.system,
    input,
    max_output_tokens: req.maxTokens ?? 16_000,
    ...(req.tools
      ? { tools: req.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters, strict: false })) }
      : {}),
    ...(req.jsonSchema ? { text: { format: { type: 'json_schema', name: req.jsonSchema.name, strict: true, schema: req.jsonSchema.schema } } } : {}),
  };
}

export function parseResponsesResponse(json: any): LlmResponse {
  const output: any[] = Array.isArray(json?.output) ? json.output : [];
  if (json?.status === 'failed') throw new LlmError(`OpenAI 요청이 실패했습니다. ${String(json?.error?.message ?? '').slice(0, 200)}`);
  const complete = json?.status === undefined || json.status === 'completed';
  const toolCalls = complete
    ? output.filter((o) => o.type === 'function_call').map((o) => ({ id: String(o.call_id), name: String(o.name), args: parseArgs(o.arguments) }))
    : [];
  const content = output.filter((o) => o.type === 'message').flatMap((o) => (Array.isArray(o.content) ? o.content : []));
  const refused = content.some((c) => c.type === 'refusal') || json?.incomplete_details?.reason === 'content_filter';
  return {
    text: content.map((c) => (c.type === 'output_text' ? String(c.text) : '')).join(''),
    toolCalls,
    stop: toolCalls.length ? 'tool' : refused ? 'refusal' : complete ? 'end' : 'length',
    usage: { inputTokens: json?.usage?.input_tokens ?? 0, outputTokens: json?.usage?.output_tokens ?? 0 },
    raw: output,
  };
}

/** Chat Completions. Ollama·vLLM·LM Studio 등 호환 서버용. */
export function buildChatBody(model: string, req: LlmRequest, official = false): Record<string, unknown> {
  const messages: unknown[] = [{ role: 'system', content: req.system }];
  for (const m of req.messages) {
    if (m.role === 'user') messages.push({ role: 'user', content: m.text });
    else if (m.role === 'assistant') messages.push(m.raw);
    else {
      for (const r of m.results) messages.push({ role: 'tool', tool_call_id: r.callId, content: r.isError ? `오류: ${r.text}` : r.text });
      // tool 메시지는 텍스트만 받으므로 이미지는 이어지는 user 메시지로 보낸다.
      for (const r of m.results)
        if (r.image) messages.push({ role: 'user', content: [{ type: 'text', text: '요청한 화면 캡처입니다.' }, { type: 'image_url', image_url: { url: dataUrl(r.image) } }] });
    }
  }
  return {
    model,
    messages,
    [official ? 'max_completion_tokens' : 'max_tokens']: req.maxTokens ?? 16_000,
    ...(req.tools ? { tools: req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })) } : {}),
    ...(req.jsonSchema
      ? { response_format: { type: 'json_schema', json_schema: { name: req.jsonSchema.name, strict: true, schema: req.jsonSchema.schema } } }
      : {}),
  };
}

export function parseChatResponse(json: any): LlmResponse {
  const choice = json?.choices?.[0];
  if (!choice?.message) throw new LlmError('AI 서버 응답에 결과가 없습니다.');
  const msg = choice.message;
  const finish = choice.finish_reason;
  const cut = finish === 'length' || finish === 'content_filter';
  const toolCalls = cut
    ? []
    : (Array.isArray(msg.tool_calls) ? msg.tool_calls : [])
        .filter((t: any) => t.function)
        .map((t: any) => ({ id: String(t.id), name: String(t.function.name), args: parseArgs(t.function.arguments) }));
  return {
    text: typeof msg.content === 'string' ? msg.content : '',
    toolCalls,
    stop: toolCalls.length ? 'tool' : finish === 'length' ? 'length' : finish === 'content_filter' || msg.refusal ? 'refusal' : 'end',
    usage: { inputTokens: json?.usage?.prompt_tokens ?? 0, outputTokens: json?.usage?.completion_tokens ?? 0 },
    raw: { role: 'assistant', content: msg.content ?? null, ...(msg.tool_calls?.length ? { tool_calls: msg.tool_calls } : {}) },
  };
}

export class OpenAiProvider implements LlmProvider {
  readonly kind = 'openai';
  readonly model: string;
  readonly style: OpenAiApiStyle;
  private base: string;
  private official: boolean;
  constructor(private config: LlmConfig) {
    this.model = config.model;
    this.base = checkBaseUrl(config.baseUrl || 'https://api.openai.com/v1');
    this.official = new URL(this.base).hostname === 'api.openai.com';
    this.style = config.openaiApi ?? (this.official ? 'responses' : 'chat');
  }
  async complete(req: LlmRequest): Promise<LlmResponse> {
    const headers: Record<string, string> = this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {};
    if (this.style === 'responses')
      return parseResponsesResponse(await postJson(`${this.base}/responses`, headers, buildResponsesBody(this.model, req), this.config, req.signal));
    return parseChatResponse(await postJson(`${this.base}/chat/completions`, headers, buildChatBody(this.model, req, this.official), this.config, req.signal));
  }
}
