import Anthropic from '@anthropic-ai/sdk';
import { abortReason } from '../abort.js';
import { checkBaseUrl, explainStatus } from './http.js';
import { LlmError, type ChatMessage, type LlmConfig, type LlmProvider, type LlmRequest, type LlmResponse } from './types.js';

export function toAnthropicMessages(messages: ChatMessage[]): Anthropic.MessageParam[] {
  return messages.map((m): Anthropic.MessageParam => {
    if (m.role === 'user') return { role: 'user', content: m.text };
    if (m.role === 'assistant') return { role: 'assistant', content: m.raw as Anthropic.ContentBlockParam[] };
    return {
      role: 'user',
      content: m.results.map((r) => ({
        type: 'tool_result' as const,
        tool_use_id: r.callId,
        ...(r.isError ? { is_error: true } : {}),
        content: [
          { type: 'text' as const, text: r.text },
          ...(r.image
            ? [{ type: 'image' as const, source: { type: 'base64' as const, media_type: r.image.mediaType, data: r.image.base64 } }]
            : []),
        ],
      })),
    };
  });
}

export function buildAnthropicBody(model: string, req: LlmRequest): Anthropic.MessageCreateParamsNonStreaming {
  return {
    model,
    max_tokens: req.maxTokens ?? 16_000,
    cache_control: { type: 'ephemeral' },
    system: req.system,
    messages: toAnthropicMessages(req.messages),
    ...(req.tools
      ? { tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters as Anthropic.Tool.InputSchema })) }
      : {}),
    ...(req.jsonSchema ? { output_config: { format: { type: 'json_schema' as const, schema: req.jsonSchema.schema } } } : {}),
  };
}

export function parseAnthropicResponse(message: Anthropic.Message): LlmResponse {
  const calls = message.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
  const stop = message.stop_reason;
  if (stop === 'schema_enforcement_failed') throw new LlmError('AI 출력이 요구한 형식과 맞지 않았습니다. 다시 시도해 주세요.');
  return {
    text: message.content.map((b) => (b.type === 'text' ? b.text : '')).join(''),
    // 다른 이유로 멈춘 응답의 도구 호출은 잘렸을 수 있으므로 실행하지 않는다.
    toolCalls: stop === 'tool_use' ? calls.map((b) => ({ id: b.id, name: b.name, args: (b.input ?? {}) as Record<string, unknown> })) : [],
    stop: stop === 'tool_use' ? 'tool' : stop === 'refusal' ? 'refusal' : stop === 'max_tokens' || stop === 'model_context_window_exceeded' ? 'length' : 'end',
    usage: {
      inputTokens: message.usage.input_tokens + (message.usage.cache_read_input_tokens ?? 0) + (message.usage.cache_creation_input_tokens ?? 0),
      outputTokens: message.usage.output_tokens,
    },
    raw: message.content,
  };
}

export class AnthropicProvider implements LlmProvider {
  readonly kind = 'anthropic';
  readonly model: string;
  private client: Anthropic;
  constructor(private config: LlmConfig) {
    this.model = config.model;
    this.client = new Anthropic({
      apiKey: config.apiKey,
      authToken: null, // 환경변수의 다른 자격 증명을 섞어 쓰지 않는다
      baseURL: checkBaseUrl(config.baseUrl || 'https://api.anthropic.com'),
      timeout: config.timeoutMs ?? 120_000,
      maxRetries: config.maxRetries ?? 2,
    });
  }
  async complete(req: LlmRequest): Promise<LlmResponse> {
    try {
      return parseAnthropicResponse(await this.client.messages.create(buildAnthropicBody(this.model, req), { signal: req.signal }));
    } catch (e) {
      if (req.signal?.aborted) throw abortReason(req.signal);
      if (e instanceof Anthropic.APIError) throw explainStatus(e.status, e.message, this.config.apiKey);
      throw e;
    }
  }
}
