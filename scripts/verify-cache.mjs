// 설치된 실제 AI CLI로 케이스를 실행해 캐시를 만들고, LLM 없이 다시 실행한다. 사용자 계정의 사용량이 든다(약 7~9회 호출).
// TC-03은 첫 화면만 보는 케이스, TC-04는 결과가 처음부터 보여 AI가 조작 없이 통과시키기 쉬운 케이스(캐시되면 안 된다).
// 실행: npm run verify:cache -- gemini [모델명]   로컬 픽스처 내용만 전송한다.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectCli, disposeLocalCli, LocalCliProvider, runCase } from '../packages/core/dist/index.js';
import { startFixture } from '../fixtures/server.mjs';

const [preset, model = ''] = process.argv.slice(2);
if (!['gemini', 'agy', 'claude', 'codex'].includes(preset)) { console.error('사용법: npm run verify:cache -- <gemini|agy|claude|codex> [모델명]'); process.exit(2); }

const tmp = mkdtempSync(join(tmpdir(), 'qa-pilot-verify-cache-'));
const CASES = [
  { code: 'TC-01', title: '상품 목록에서 첫 상품을 누르면 상품 상세 화면이 열린다', steps: '', expected: '"상품 상세" 제목이 보인다', path: '/products' },
  { code: 'TC-02', title: '항목명 "우산", 금액 23000으로 지출을 추가하면 목록에 나타난다', steps: '항목명과 금액을 입력하고 지출 추가를 누른다', expected: '목록에 "우산 · 23,000원"이 보인다', path: '/' },
  { code: 'TC-03', title: '메인 화면에 "월간 가계부" 제목이 보인다', steps: '', expected: '', path: '/' },
  { code: 'TC-04', title: '항목명 "점심", 금액 9000으로 지출을 추가하면 목록에 나타난다', steps: '', expected: '목록에 "점심 · 9,000원"이 보인다', path: '/' },
];
const NOT_CACHED = 'TC-04';
const banned = { kind: 'openai', model: 'banned', complete: () => { throw new Error('캐시 실행이 LLM을 호출했습니다.'); } };
const show = (r) => `${r.status} · ${(r.durationMs / 1000).toFixed(1)}초 · LLM ${r.usage.llmCalls}회 · 입력 ${r.usage.inputTokens}·출력 ${r.usage.outputTokens} 토큰`;
try {
  console.log(`${preset} ${(await detectCli(preset)).version ?? '버전 미확인'}`);
  await Promise.all(CASES.map(async (testCase) => {
    const [site, prod] = await Promise.all([startFixture(), startFixture()]);
    const run = (provider, baseUrl, cache) => runCase({ provider, baseUrl, testCase, cache, artifactsDir: join(tmp, testCase.code), timeoutMs: 180_000 });
    try {
      const ai = await run(new LocalCliProvider({ preset, model }), site.url);
      const out = [`${testCase.code} AI 실행: ${show(ai)}`, `  ${ai.summary}`];
      out.push(`  동작: ${ai.steps.map((s) => s.action.type).join(' → ')}`);
      if (testCase.code === NOT_CACHED) {
        const wrong = !!ai.cache && !ai.cache.steps.some((s) => s.action === 'click' || s.action === 'press');
        out.push(ai.cache ? `  캐시됨: ${ai.cache.steps.map((s) => JSON.stringify(s)).join(' ')}` : `  캐시 없음(기대한 대로): ${ai.cacheSkipReason ?? '통과하지 않음'}`);
        if (wrong) process.exitCode = 1;
      } else if (ai.cache) {
        const cached = await run(banned, prod.url, ai.cache);
        out.push(`  캐시 재실행(다른 주소): ${show(cached)}`, `  ${cached.summary}`, ...ai.cache.steps.map((s) => `    ${JSON.stringify(s)}`));
        if (cached.status !== 'passed' || cached.usage.llmCalls) process.exitCode = 1;
      } else { out.push(`  캐시 없음: ${ai.cacheSkipReason ?? '통과하지 않음'}`); process.exitCode = 1; }
      console.log(out.join('\n'));
    } finally { await Promise.all([site.close(), prod.close()]); }
  }));
} finally {
  await disposeLocalCli();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
