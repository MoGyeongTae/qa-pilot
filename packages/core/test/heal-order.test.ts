import { describe, expect, it } from 'vitest';
import { CachedRunner } from '../src/cachedRunner.js';
import type { CachedStep, LlmProvider } from '../src/index.js';
import { at, banned, gate, signal } from './cache-helpers.js';
import { refOf } from './helpers.js';
import { buttons, cacheOf, click, Healer, mount, see, testCase } from './heal-helpers.js';

// 첫 탐색이 실패해 API를 기다리기 시작하는 순간을 알아내, 응답이 언제 오는지를 시간이 아니라 순서로 정한다.
interface Inner { o: { baseUrl: string }; waitForApi(ms: number): Promise<boolean> }
const proto = CachedRunner.prototype as unknown as Inner;
const original = proto.waitForApi;
const watching = new Map<string, { onWait: () => void; waited: boolean[] }>();
proto.waitForApi = async function (ms) {
  const w = watching.get(this.o.baseUrl)!;
  w.onWait();
  const waited = await original.call(this, ms);
  w.waited.push(waited);
  return waited;
};
async function start(html: string, llm: LlmProvider, steps: CachedStep[], onWait = () => {}) {
  const baseUrl = mount(html);
  const waited: boolean[] = [];
  watching.set(baseUrl, { onWait, waited });
  return { r: await at(llm, { testCase, cache: cacheOf(...steps), selfHealingEnabled: true, baseUrl }), waited };
}
const gone: CachedStep = { action: 'assert_text_hidden', intent: '사라짐', value: '커피 4,500원' };
/** 목록 API가 응답한 뒤에야 내용이 보이는 화면. */
const lateList = (url: string, rows: string) => `<div id="list"></div><script>fetch('${url}').then((r) => r.text()).then(() => { list.innerHTML = ${JSON.stringify(rows)}; });</script>`;

describe.concurrent('첫 조작 전에 통과 근거를 확인하는 순서', () => {
  it('목록 API가 늦어 요소를 못 찾았으면, 기다려 다시 찾은 뒤에 확인한다', async () => {
    const api = gate();
    const llm = banned();
    const { r, waited } = await start(lateList(api.url, `커피 4,500원 <button onclick="list.textContent=''">삭제</button>`), llm, [click('삭제'), gone], api.open);
    expect(r).toMatchObject({ status: 'passed', executionMode: 'cached', usage: { llmCalls: 0 } });
    expect(r.heals).toBeUndefined();
    expect([waited, llm.calls]).toEqual([[true], 0]);
  });
  it('기다린 뒤에도 요소가 없고 근거가 이미 참이면 AI를 부르지 않는다', async () => {
    const api = gate();
    const llm = banned();
    const { r, waited } = await start(lateList(api.url, '<button>비우기</button>'), llm, [click('삭제'), gone], api.open);
    expect(r).toMatchObject({ status: 'blocked', failedStep: 2, usage: { llmCalls: 0 } });
    expect([waited, llm.calls]).toEqual([[true], 0]);
  });
  it('기다릴 API가 없어도 AI를 부르기 전에 확인한다', async () => {
    const llm = banned();
    const { r } = await start('<button>비우기</button>', llm, [click('삭제'), gone]);
    expect(r).toMatchObject({ status: 'blocked', failedStep: 2, usage: { llmCalls: 0 } });
    expect(llm.calls).toBe(0);
  });
  it('AI의 답을 기다리는 사이에 근거가 참이 되면 복구한 요소를 누르지 않는다', async () => {
    const already = signal("r.textContent = '저장 완료'");
    const llm = new Healer(async (s) => { await already.fire(); return { status: 'found', ref: refOf(s, '보관하기') }; });
    const { r } = await start(buttons(['보관하기', '눌림']) + already.script, llm, [click('저장'), see('저장 완료')]);
    expect(r).toMatchObject({ status: 'blocked', failedStep: 2, usage: { llmCalls: 1 } });
    expect(r.proposedCache).toBeUndefined();
  });
});
