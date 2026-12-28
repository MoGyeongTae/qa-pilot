import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser } from 'playwright';
import { afterAll, beforeAll } from 'vitest';
import { startFixture } from '../../../fixtures/server.mjs';
import { launchBrowser, runCase, type ChatMessage, type LlmProvider, type LlmRequest, type LlmResponse, type RunCaseOptions } from '../src/index.js';

export let site: Awaited<ReturnType<typeof startFixture>>;
let browser: Browser;
export let dir: string;
beforeAll(async () => {
  site = await startFixture();
  browser = await launchBrowser({ headless: true });
  dir = mkdtempSync(join(tmpdir(), 'qa-pilot-test-'));
});
afterAll(async () => {
  await browser?.close();
  await site?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

export type Move = [name: string, args: Record<string, unknown>] | null;
const lastText = (m: ChatMessage[]) => {
  const l = m[m.length - 1]!;
  return l.role === 'tool' ? l.results[l.results.length - 1]!.text : l.role === 'user' ? l.text : '';
};
export const refOf = (snapshot: string, needle: string) => {
  const line = snapshot.split('\n').find((l) => l.includes(needle) && /\[ref=/.test(l));
  return /\[ref=((?:f\d+)?e\d+)\]/.exec(line ?? '')?.[1] ?? 'e99999';
};
/** 스냅샷을 보고 다음 도구를 고르는 가짜 LLM. */
export class FakeLlm implements LlmProvider {
  readonly kind = 'openai';
  readonly model = 'fake';
  seen: string[] = [];
  requests: LlmRequest[] = [];
  constructor(private script: (snap: string, turn: number) => Move | Move[] | Promise<Move | Move[]>) {}
  async complete(req: LlmRequest): Promise<LlmResponse> {
    const snap = lastText(req.messages);
    this.seen.push(snap);
    this.requests.push(req);
    const out = await this.script(snap, this.seen.length);
    const moves = out === null ? [] : Array.isArray(out[0]) ? (out as Move[]) : [out as Move];
    const toolCalls = moves.map((m, i) => ({ id: `c${this.seen.length}-${i}`, name: m![0], args: { intent: '테스트 동작', ...m![1] } }));
    return { text: '', toolCalls, stop: toolCalls.length ? 'tool' : 'end', usage: { inputTokens: 10, outputTokens: 5 }, raw: { any: 1 } };
  }
}
export const run = (provider: LlmProvider, path = '/', extra: Partial<RunCaseOptions> = {}) =>
  runCase({
    provider, browser, baseUrl: site.url, artifactsDir: join(dir, Math.random().toString(36).slice(2)),
    testCase: { code: 'TC-01', title: '테스트', steps: '', expected: '', path }, ...extra,
  });
export const pass: Move = ['finish', { verdict: 'pass', summary: '확인함' }];
