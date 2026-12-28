import { AnthropicProvider } from './anthropic.js';
import { GeminiProvider } from './gemini.js';
import { OpenAiProvider } from './openai.js';
import { LlmError, type LlmConfig, type LlmProvider, type ProviderKind } from './types.js';

/** 2026-12-28 공식 문서 기준 기본값. 모델 ID는 설정에서 자유롭게 바꿀 수 있다. */
export const DEFAULT_MODELS: Record<ProviderKind, { run: string; draft: string; suggestions: string[] }> = {
  anthropic: { run: 'claude-sonnet-5-6', draft: 'claude-haiku-5-5', suggestions: ['claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-opus-5-6'] },
  gemini: { run: 'gemini-helium', draft: 'gemini-3.5-flash-lite', suggestions: ['gemini-helium', 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-4-carbon'] },
  openai: { run: 'gpt-6.2-sol', draft: 'gpt-6-luna', suggestions: ['gpt-6.2-sol', 'gpt-6-luna', 'gpt-6.3-astra'] },
};

export function createProvider(config: LlmConfig): LlmProvider {
  if (!config.model.trim()) throw new LlmError('모델 이름을 입력해 주세요.');
  if (!config.apiKey && !(config.provider === 'openai' && config.baseUrl)) throw new LlmError('API Key가 등록되지 않았습니다. 설정에서 등록해 주세요.');
  switch (config.provider) {
    case 'anthropic':
      return new AnthropicProvider(config);
    case 'gemini':
      return new GeminiProvider(config);
    case 'openai':
      return new OpenAiProvider(config);
  }
}

export * from './types.js';
export { AnthropicProvider, buildAnthropicBody, parseAnthropicResponse } from './anthropic.js';
export { GeminiProvider, buildGeminiBody, parseGeminiResponse } from './gemini.js';
export { OpenAiProvider, buildChatBody, buildResponsesBody, parseChatResponse, parseResponsesResponse } from './openai.js';
export { checkBaseUrl } from './http.js';
export { detectCli, disposeLocalCli, LocalCliProvider, resolveCli, type CliStatus, type LocalCliConfig } from './localCli.js';
export { checkCliModel, checkCustomArgs, CLI_PRESETS, findCli, type CliPreset } from './cliPresets.js';
export { checkExecutable } from './cliProcess.js';
