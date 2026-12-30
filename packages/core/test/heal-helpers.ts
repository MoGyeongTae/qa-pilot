import type { CachedLocator, CachedStep, CaseCache, LlmProvider, LlmRequest, LlmResponse, RunCaseOptions } from '../src/index.js';
import { specHash } from '../src/index.js';
import { at, web } from './cache-helpers.js';
import { refOf } from './helpers.js';

type Answer = { status: string; ref?: unknown; reason?: string } | string;
/** 화면을 보고 대신할 요소를 답하는 가짜 AI. */
export class Healer implements LlmProvider {
  readonly kind = 'openai';
  readonly model = 'healer';
  requests: LlmRequest[] = [];
  constructor(private answer: (screen: string, call: number) => Answer | Promise<Answer>, private stop: LlmResponse['stop'] = 'end') {}
  get prompts() { return this.requests.map((r) => (r.messages[0] as { text: string }).text); }
  async complete(req: LlmRequest): Promise<LlmResponse> {
    this.requests.push(req);
    const text = (req.messages[0] as { text: string }).text;
    const a = await this.answer(text.slice(text.indexOf('현재 화면')), this.requests.length);
    return { text: typeof a === 'string' ? a : JSON.stringify({ ref: '', reason: '이름이 바뀌었습니다.', ...a }), toolCalls: [], stop: this.stop, usage: { inputTokens: 100, outputTokens: 20 }, raw: null };
  }
}
/** 스냅샷에서 이 문구가 있는 줄의 요소를 고른다. */
export const pick = (needle: string, extra: { reason?: string } = {}) => new Healer((s) => ({ status: 'found', ref: refOf(s, needle), ...extra }));

export const testCase = { code: 'TC-01', title: '저장하면 완료 문구가 보인다', steps: '', expected: '저장 완료', path: '/' };
export const role = (value: string, name: string): CachedLocator => ({ by: 'role', value, name });
export const click = (name: string): CachedStep => ({ action: 'click', intent: `${name} 클릭`, locator: role('button', name) });
export const see = (value: string): CachedStep => ({ action: 'assert_text_visible', intent: `${value} 확인`, value });
export const cacheOf = (...steps: CachedStep[]): CaseCache => ({ version: 1, specHash: specHash(testCase), steps: [{ action: 'goto', intent: '시작 페이지 진입', relativePath: '/' }, ...steps] });
/** 테스트마다 다른 주소에 화면을 올려 동시에 실행할 수 있게 한다. 요소를 못 찾았다고 보기까지 8초가 걸리기 때문이다. */
const pages: string[] = [];
export function mount(html: string): string {
  web.html = (path) => pages[Number(/^\/p(\d+)\//.exec(path)?.[1])] ?? '';
  return `${web.base}/p${pages.push(html) - 1}/`;
}
export const healRun = (html: string, llm: LlmProvider | undefined, cache: CaseCache, extra: Partial<RunCaseOptions> = {}) =>
  at(llm as LlmProvider, { testCase, cache, selfHealingEnabled: true, baseUrl: mount(html), ...extra });
/** 누르면 문구가 바뀌는 버튼들. */
export const buttons = (...list: [name: string, result: string, attrs?: string][]) => `${list.map(([n, r, a = '']) => `<button ${a} onclick="r.textContent='${r}'">${n}</button>`).join('')}<p id="r"></p>`;
