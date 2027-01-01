import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { crawlSite, disposeLocalCli, generateChecklist, LocalCliProvider } from '../src/index.js';
import { FakeLlm, pass, run, site } from './helpers.js';

const cli = () => new LocalCliProvider({ preset: 'custom', path: process.execPath, customArgs: [resolve(import.meta.dirname, '../../../fixtures/mock-cli.mjs'), 'qa'] });

it('API 방식과 같은 draft·runner로 초안을 만들고 케이스를 실행한다', async () => {
  const map = (await crawlSite({ url: site.url, maxPages: 2 })).map;
  const { suites } = await generateChecklist(cli(), map);
  expect(suites.flatMap((s) => s.cases)).toHaveLength(3);
  const r = await run(cli(), '/products', { testCase: { code: 'TC-03', title: '상품 목록에서 상세로 이동', steps: '', expected: '', path: '/products' } });
  expect(r).toMatchObject({ status: 'passed', summary: '상품 상세 화면이 열렸습니다.' });
  expect(r.usage.llmCalls).toBe(2);
  // 로컬 CLI로 만든 캐시도 AI 연결 없이 재실행된다.
  const again = await run(new FakeLlm(() => { throw new Error('호출 금지'); }), '/products', { testCase: { code: 'TC-03', title: '상품 목록에서 상세로 이동', steps: '', expected: '', path: '/products' }, cache: r.cache! });
  expect(again).toMatchObject({ status: 'passed', executionMode: 'cached', usage: { llmCalls: 0 } });
  await disposeLocalCli();
});

it('이미지를 못 받는 연결이면 텍스트로 진행하고 결과에 표시한다', async () => {
  const llm = new FakeLlm((_s, turn) => (turn === 1 ? ['screenshot', {}] : pass));
  Object.assign(llm, { imageInput: false });
  const r = await run(llm);
  expect(llm.seen[1]).toContain('이미지를 전달할 수 없다');
  expect(JSON.stringify(llm.requests[1]!.messages)).not.toContain('base64');
  expect(r.status).toBe('passed');
  expect(r.summary).toContain('화면 이미지를 볼 수 없어');
});
