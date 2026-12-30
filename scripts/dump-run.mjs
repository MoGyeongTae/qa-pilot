/** E2E가 실패했을 때 앱의 마지막 실행이 왜 그렇게 끝났는지 출력한다. 임시 데이터를 지우기 전에 부른다. */
export async function dumpRun(app, label = '') {
  try {
    const run = await app.windows()[0].evaluate(async () => {
      const [r] = await window.qa.listRuns();
      return r && { ...r, results: await Promise.all(r.results.map((x) => window.qa.getResult({ resultId: x.id }))) };
    });
    if (!run) return console.error(`${label}실행 기록이 없습니다.`);
    console.error(`${label}마지막 실행 #${run.id} (${run.status}, ${run.baseUrl})`);
    for (const r of run.results) {
      console.error(`  ${r.caseCode} ${r.viewport}: ${r.status} · ${r.executionMode} · LLM ${r.llmCalls}회 · ${r.durationMs}ms\n    요약: ${r.summary}`);
      for (const s of r.steps) if (s.error) console.error(`    스텝 ${s.index} (${s.title}): ${s.error}`);
      for (const h of r.heals) if (h.error) console.error(`    자가복구 ${h.stepIndex}번 스텝: ${h.error}`);
      for (const d of r.diagnostics) console.error(`    진단 [${d.kind}] 스텝 ${d.stepIndex}: ${d.message}`);
    }
  } catch (e) {
    console.error(`${label}마지막 실행을 읽지 못했습니다: ${e.message}`);
  }
}
