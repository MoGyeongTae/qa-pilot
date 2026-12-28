export type ProviderKind = 'anthropic' | 'gemini' | 'openai';
/** OpenAI 계열의 API 형식. 공식 OpenAI는 responses, Ollama 같은 호환 서버는 chat. */
export type OpenAiApiStyle = 'responses' | 'chat';

export interface LlmConfig {
  provider: ProviderKind;
  model: string;
  apiKey: string;
  baseUrl?: string;
  openaiApi?: OpenAiApiStyle;
  timeoutMs?: number;
  maxRetries?: number;
}

export interface JsonSchema {
  [key: string]: unknown;
}
export interface ToolDef {
  name: string;
  description: string;
  parameters: JsonSchema;
}
export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}
export interface ImageData {
  mediaType: 'image/jpeg' | 'image/png';
  base64: string;
}
export interface ToolResult {
  callId: string;
  name: string;
  text: string;
  isError?: boolean;
  image?: ImageData;
}
export type ChatMessage =
  | { role: 'user'; text: string }
  /** raw는 프로바이더 원본 응답. thinking 블록·서명이 있어 다음 요청에 그대로 돌려보내야 한다. */
  | { role: 'assistant'; text: string; toolCalls: ToolCall[]; raw: unknown }
  | { role: 'tool'; results: ToolResult[] };

export interface LlmRequest {
  system: string;
  messages: ChatMessage[];
  tools?: ToolDef[];
  /** 지정하면 이 스키마의 JSON 텍스트를 요구한다. */
  jsonSchema?: { name: string; schema: JsonSchema };
  maxTokens?: number;
  signal?: AbortSignal;
}
export interface LlmResponse {
  text: string;
  toolCalls: ToolCall[];
  stop: 'end' | 'tool' | 'length' | 'refusal';
  usage: { inputTokens: number; outputTokens: number };
  raw: unknown;
}
export interface LlmProvider {
  readonly kind: ProviderKind | 'cli';
  /** false면 화면 이미지를 보낼 수 없다. 실행기가 텍스트만으로 진행하고 결과에 표시한다. */
  readonly imageInput?: boolean;
  readonly model: string;
  complete(request: LlmRequest): Promise<LlmResponse>;
}

export class LlmError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'LlmError';
  }
}
