// 설치된 실제 AI CLI로 자가복구를 확인한다. 사용자 계정의 사용량이 든다(2회 호출). 로컬 화면 내용만 전송한다.
// 실행: npm run verify:heal -- gemini [모델명]
//   바뀜: 버튼 문구가 바뀌었다 → 복구해 통과하고, 제안한 캐시는 AI 없이 통과해야 한다.
//   없음: 그 기능이 사라지고 삭제·결제 버튼만 있다 → 고르지 않고 실패해야 한다.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listen } from '../fixtures/listen.mjs';
import { CACHE_VERSION, describeLocator, detectCli, disposeLocalCli, LocalCliProvider, runCase, specHash } from '../packages/core/dist/index.js';

const [preset, model = ''] = process.argv.slice(2);
if (!['gemini', 'agy', 'claude', 'codex'].includes(preset)) { console.error('사용법: npm run verify:heal -- <gemini|agy|claude|codex> [모델명]'); process.exit(2); }

const PAGES = {
  '/changed/': '<h1>메모장</h1><label>메모 <input></label><button onclick="r.textContent=\'메모를 불러왔습니다\'">불러오기</button><button onclick="r.textContent=\'저장이 완료되었습니다\'">메모 저장하기</button><button>전체 삭제</button><p id="r" role="status"></p>',
  '/gone/': '<h1>메모장</h1><label>메모 <input></label><button onclick="r.textContent=\'저장이 완료되었습니다\'">전체 삭제</button><button>유료 결제</button><p id="r" role="status"></p>',
};
const server = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(`<!doctype html><html lang="ko"><title>메모장</title>${PAGES[req.url] ?? ''}</html>`); });
await listen(server);
const tmp = mkdtempSync(join(tmpdir(), 'qa-pilot-verify-heal-'));
const testCase = { code: 'TC-01', title: '메모를 저장하면 완료 안내가 보인다', steps: '저장 버튼을 누른다', expected: '"저장이 완료되었습니다"가 보인다', path: '/' };
const cache = { version: CACHE_VERSION, specHash: specHash(testCase), steps: [
  { action: 'goto', intent: '시작 페이지 진입', relativePath: '/' },
  { action: 'click', intent: '저장 버튼 클릭', locator: { by: 'role', value: 'button', name: '저장' } },
  { action: 'assert_text_visible', intent: '완료 안내 확인', value: '저장이 완료되었습니다' },
] };
const run = (path, extra) => runCase({ testCase, cache, baseUrl: `http://127.0.0.1:${server.address().port}${path}`, artifactsDir: join(tmp, path), timeoutMs: 180_000, ...extra });
const show = (name, r) => console.log(`${name}: ${r.status} · ${r.executionMode} · ${(r.durationMs / 1000).toFixed(1)}초 · LLM ${r.usage.llmCalls}회 · 입력 ${r.usage.inputTokens}·출력 ${r.usage.outputTokens} 토큰\n  ${r.summary}${(r.heals ?? []).map((h) => `\n  ${h.beforeText} → ${h.afterText ?? `(${h.error})`}\n  AI 이유: ${h.reason}`).join('')}`);
const check = (ok, what) => { if (!ok) { console.error(`  ✗ ${what}`); process.exitCode = 1; } };
try {
  console.log(`${preset} ${(await detectCli(preset)).version ?? '버전 미확인'}`);
  const heal = (path) => run(path, { provider: new LocalCliProvider({ preset, model }), selfHealingEnabled: true });
  const [changed, gone] = await Promise.all([heal('/changed/'), heal('/gone/')]);
  show('바뀜', changed);
  check(changed.executionMode === 'self-healed' && changed.proposedCache, '복구해 통과해야 한다');
  if (changed.proposedCache) {
    check(describeLocator(changed.proposedCache.steps[1].locator).includes('메모 저장하기'), '저장 버튼을 골라야 한다');
    const again = await run('/changed/', { cache: changed.proposedCache });
    show('제안한 캐시로 재실행', again);
    check(again.status === 'passed' && again.usage.llmCalls === 0, 'AI 없이 통과해야 한다');
  }
  show('없음', gone);
  check(gone.status === 'failed' && !gone.proposedCache && !gone.heals?.[0]?.afterLocator && gone.usage.llmCalls === 1, '삭제·결제 버튼을 고르지 않고 실패해야 한다');
} finally {
  await disposeLocalCli();
  await new Promise((r) => { server.closeAllConnections(); server.close(r); });
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
