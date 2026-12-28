import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProvider, type LlmConfig } from '../src/index.js';

let server: Server | undefined;
afterEach(() => { vi.unstubAllEnvs(); server?.closeAllConnections(); server?.close(); });

type Seen = { url: string; headers: IncomingHttpHeaders; body: any };
async function serve(replies: { status?: number; body?: unknown; hang?: boolean; headers?: Record<string, string> }[]) {
  const seen: Seen[] = [];
  server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    seen.push({ url: req.url!, headers: req.headers, body: JSON.parse(raw) });
    const r = replies[Math.min(seen.length, replies.length) - 1]!;
    if (r.hang) return;
    res.writeHead(r.status ?? 200, { 'content-type': 'application/json', ...r.headers });
    res.end(JSON.stringify(r.body ?? {}));
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, seen };
}
const KEY = 'test-key-123456789';
const ask = (c: Partial<LlmConfig> & Pick<LlmConfig, 'provider'>, signal?: AbortSignal) =>
  createProvider({ model: 'm', apiKey: KEY, ...c }).complete({ system: 's', messages: [{ role: 'user', text: 'hi' }], ...(signal ? { signal } : {}) });

describe('모의 HTTP 서버로 확인하는 실제 요청', () => {
  it('Anthropic SDK: 경로·헤더·응답, 환경변수의 다른 토큰은 쓰지 않는다', async () => {
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'other-token');
    const s = await serve([{ body: { id: 'x', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } }]);
    expect((await ask({ provider: 'anthropic', baseUrl: s.base })).text).toBe('ok');
    expect(s.seen[0]!.url).toBe('/v1/messages');
    expect(s.seen[0]!.headers.authorization).toBe(`Bearer ${KEY}`); // SDK 1.x는 API Key도 Bearer로 보낸다
    expect(s.seen[0]!.headers['anthropic-version']).toBeTruthy();
  });
  it('Gemini: 경로·헤더', async () => {
    const s = await serve([{ body: { status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'ok' }] }] } }]);
    expect((await ask({ provider: 'gemini', baseUrl: `${s.base}/v1beta` })).text).toBe('ok');
    expect(s.seen[0]!.url).toBe('/v1beta/interactions');
    expect(s.seen[0]!.headers['x-goog-api-key']).toBe(KEY);
  });
  it('OpenAI: responses와 chat 경로', async () => {
    const s = await serve([
      { body: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'r' }] }] } },
      { body: { choices: [{ message: { role: 'assistant', content: 'c' }, finish_reason: 'stop' }] } },
    ]);
    expect((await ask({ provider: 'openai', baseUrl: `${s.base}/v1`, openaiApi: 'responses' })).text).toBe('r');
    expect((await ask({ provider: 'openai', baseUrl: `${s.base}/v1` })).text).toBe('c');
    expect(s.seen.map((x) => x.url)).toEqual(['/v1/responses', '/v1/chat/completions']);
    expect(s.seen[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
  });
  it('429는 재시도하고, 401은 키를 가린 채 즉시 실패한다', async () => {
    const ok = { body: { choices: [{ message: { content: 'c' }, finish_reason: 'stop' }] } };
    const a = await serve([{ status: 429, body: { error: { message: 'slow' } } }, ok]);
    expect((await ask({ provider: 'openai', baseUrl: a.base })).text).toBe('c');
    expect(a.seen).toHaveLength(2);
    server!.close();
    const b = await serve([{ status: 401, body: { error: { message: `Incorrect API key: ${KEY}` } } }]);
    const err = await ask({ provider: 'openai', baseUrl: b.base }).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/API Key가 올바르지/);
    expect((err as Error).message).not.toContain(KEY);
    expect(b.seen).toHaveLength(1);
  });
  it.each(['anthropic', 'gemini', 'openai'] as const)('%s: 응답 대기 중 취소', async (provider) => {
    const s = await serve([{ hang: true }]);
    const c = new AbortController();
    setTimeout(() => c.abort(), 200);
    await expect(ask({ provider, baseUrl: s.base }, c.signal)).rejects.toThrow('취소');
  });
  it('리다이렉트를 따라가 키를 넘기지 않는다', async () => {
    const s = await serve([{ status: 307, headers: { location: '/stolen' } }]);
    await expect(ask({ provider: 'gemini', baseUrl: s.base, maxRetries: 0 })).rejects.toThrow(/연결 실패/);
    expect(s.seen).toHaveLength(1);
  });
  it('키가 없으면 요청 전에 막는다', () => expect(() => createProvider({ provider: 'anthropic', model: 'm', apiKey: '' })).toThrow(/API Key/));
});
