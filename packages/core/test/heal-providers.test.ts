import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createProvider, disposeLocalCli, LocalCliProvider, type LlmConfig, type LlmProvider } from '../src/index.js';
import { refOf } from './helpers.js';
import { buttons, cacheOf, click, healRun, see } from './heal-helpers.js';

/** 받은 요청의 프롬프트에서 요소를 골라 각 API의 응답 형식으로 돌려준다. */
const seen: { url: string; body: any }[] = [];
const server = createServer(async (req, res) => {
  let raw = '';
  for await (const c of req) raw += c;
  const body = JSON.parse(raw);
  seen.push({ url: req.url!, body });
  const prompt: string = (body.messages?.at(-1) ?? body.input[0]).content[0]?.text ?? (body.messages?.at(-1) ?? body.input[0]).content;
  const text = JSON.stringify({ status: 'found', ref: refOf(prompt.slice(prompt.indexOf('현재 화면')), 'button "보관하기"'), reason: '이름이 바뀌었습니다.' });
  const reply = req.url!.endsWith('/messages') ? { id: 'x', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 7, output_tokens: 3 } }
    : req.url!.endsWith('/interactions') ? { status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text }] }], usage: { total_input_tokens: 7, total_output_tokens: 3 } }
    : req.url!.endsWith('/responses') ? { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 7, output_tokens: 3 } }
    : { choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 3 } };
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(reply));
});
let base: string;
beforeAll(async () => { await new Promise<void>((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; });
afterAll(async () => { server.closeAllConnections(); server.close(); await disposeLocalCli(); });

const api = (c: Pick<LlmConfig, 'provider' | 'openaiApi'>) => () => createProvider({ model: 'm', apiKey: 'test-key-123456789', baseUrl: base, ...c });
const cli = () => new LocalCliProvider({ preset: 'custom', path: process.execPath, customArgs: [resolve(import.meta.dirname, '../../../fixtures/mock-cli.mjs'), 'qa'] });
it.concurrent.each<[string, () => LlmProvider, string | null, (b: any) => unknown]>([
  ['Anthropic', api({ provider: 'anthropic' }), '/v1/messages', (b) => b.output_config.format.schema],
  ['Gemini', api({ provider: 'gemini' }), '/interactions', (b) => b.response_format.schema],
  ['OpenAI Responses', api({ provider: 'openai', openaiApi: 'responses' }), '/responses', (b) => b.text.format.schema],
  ['OpenAI Chat', api({ provider: 'openai', openaiApi: 'chat' }), '/chat/completions', (b) => b.response_format.json_schema.schema],
  ['로컬 CLI', cli, null, () => null],
])('%s 형식으로 복구를 요청하고 답을 쓴다', async (_n, make, url, schema) => {
  const html = buttons(['보관하기', '저장 완료']);
  const r = await healRun(html, make(), cacheOf(click('저장'), see('저장 완료')));
  expect(r).toMatchObject({ status: 'passed', executionMode: 'self-healed', usage: { llmCalls: 1 }, heals: [{ afterText: 'button "보관하기"' }] });
  expect(r.proposedCache).toBeDefined();
  if (url) {
    const mine = seen.filter((s) => s.url === url);
    expect(mine).toHaveLength(1);
    expect(schema(mine[0]!.body)).toMatchObject({ required: ['status', 'ref', 'reason'], additionalProperties: false });
    expect(r.usage).toMatchObject({ inputTokens: 7, outputTokens: 3 });
  }
});
