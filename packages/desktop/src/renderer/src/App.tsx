import { useEffect, useRef } from 'react';
import { ChaosTag, ContextTags, ModeTag, Pill } from './components/Badges';
import { Dashboard } from './screens/Dashboard';
import { Report } from './screens/Report';
import { SettingsScreen } from './screens/Settings';
import { Workspace } from './screens/Workspace';
import { Zero } from './screens/Zero';
import { api, useStore } from './store';
import { hostOf, Progress, SiteIcon, VIEWPORT_SHORT } from './util';

/** 진행률은 스텝마다 바뀌므로 이 배너만 다시 그린다. */
function RunBanner() {
  const run = useStore((s) => s.run);
  const attempt = useStore((s) => s.attempt);
  if (!run) return null;
  return (
    <div className="card mb-3 p-3.5">
      <div className="flex items-center justify-between gap-3 text-xs font-semibold">
        <span className="truncate">{run.chaos ? '공격 실행 중' : '실행 중'} ({run.index}/{run.total}): {run.siteName} · {run.caseCode} {run.caseTitle}</span>
        <span className="flex items-center gap-2">
          {run.chaos && <ChaosTag config={run.chaos} />}
          <ModeTag mode={run.executionMode} usedAi={run.healing} />
          <Pill tone="info">{run.headed ? 'Headed' : 'Headless'} 실행 중</Pill>
          <button className="btn btn-sm btn-danger" onClick={() => void attempt(() => api.cancelRun())}>■ 중지</button>
        </span>
      </div>
      <Progress label="실행 진행률" percent={Math.round(((run.index - 0.5) / run.total) * 100)} />
      <div className="flex min-w-0 items-center gap-2 text-[11px]"><span className="max-w-[60%] min-w-0 shrink-0"><ContextTags env={run.envName} session={run.session} headerNames={run.headerNames} /></span><span className="truncate text-dim">{VIEWPORT_SHORT[run.viewport]} · {run.stepTitle}</span></div>
    </div>
  );
}

function Toast() {
  const toast = useStore((s) => s.toast);
  if (!toast) return null;
  return <div role="alert" className={`fixed bottom-5 left-1/2 z-30 max-w-xl -translate-x-1/2 rounded-lg border border-l-4 border-line bg-surface px-4 py-2.5 text-xs font-medium shadow-lg whitespace-pre-line select-text ${toast.kind === 'ok' ? 'border-l-ok' : 'border-l-err'}`}>{toast.text}</div>;
}

export function App() {
  const app = useStore((s) => s.app);
  const screen = useStore((s) => s.screen);
  const site = useStore((s) => s.site);
  const envId = useStore((s) => s.envId);
  const caseCode = useStore((s) => s.result?.caseCode);
  const reportSite = useStore((s) => s.resultRun?.siteName);
  const runId = useStore((s) => s.resultRun?.id);
  const go = useStore((s) => s.go);
  const openSite = useStore((s) => s.openSite);
  const openResult = useStore((s) => s.openResult);
  // 다른 화면이나 다른 실행의 리포트로 옮기면 맨 위부터 보인다. 같은 실행의 케이스를 바꿀 때는 그대로 둔다.
  const main = useRef<HTMLElement>(null);
  useEffect(() => { main.current?.scrollTo(0, 0); }, [screen, site?.id, runId]);
  if (!app) return <div className="flex h-full items-center justify-center text-dim">불러오는 중...<Toast /></div>;
  const env = site?.envs.find((e) => e.id === envId);
  const path = {
    zero: app.sites.length ? '새 URL 추가 — 스캔하면 사이트 카테고리로 자동 등록' : '시작하기 — 등록된 사이트 없음',
    dashboard: `통합 대시보드 — ${app.sites.length}개 사이트 관리 중`,
    workspace: site ? `${site.name}${env ? ` — ${env.name} (${hostOf(env.url)})` : ''}` : '',
    report: caseCode ? `실행 리포트 — ${reportSite} / ${caseCode}` : '실행 리포트',
    settings: '설정 — AI 연결 및 실행 안전장치',
  }[screen];
  const { label, problem } = app.llm;

  return (
    <div className="flex h-full flex-col">
      <header className="drag flex h-10 shrink-0 items-center justify-between gap-3 border-b border-line bg-titlebar pl-4 pr-[150px]">
        <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs font-bold">QA Pilot <Pill tone="info"><span className="text-[10px]">v{app.version}</span></Pill></div>
        <div className="truncate font-mono text-xs text-dim">{path}</div>
        <Pill tone={problem ? 'warn' : 'ok'}>
          <span className="size-1.5 rounded-full bg-current" /><span className="font-medium">{label}{problem && ` · ${problem}`}</span>
        </Pill>
      </header>

      <div className="flex min-h-0 flex-1">
        <nav aria-label="주 메뉴" className="flex w-[215px] shrink-0 flex-col justify-between overflow-y-auto border-r border-line bg-sidebar px-3 py-4">
          <div>
            <div className="nav-title !mt-0">개요</div>
            <button className={`nav-item ${screen === 'dashboard' ? 'active' : ''}`} onClick={() => go('dashboard')}><span>📊 통합 대시보드</span></button>
            <div className="nav-title">내 사이트 (자동 카테고리)</div>
            {app.sites.map((x) => (
              <button key={x.id} className={`nav-item ${screen === 'workspace' && site?.id === x.id ? 'active' : ''}`} onClick={() => void openSite(x.id)}>
                <span className="flex min-w-0 items-center gap-[7px]"><SiteIcon site={x} /><span className="truncate">{x.name}</span></span>
                {x.executed > 0
                  ? <Pill tone={x.passed === x.executed ? 'ok' : 'err'}>{x.passed}/{x.executed}</Pill>
                  : <Pill tone="muted">{x.caseCount}</Pill>}
              </button>
            ))}
            <button className={`nav-item text-dim ${screen === 'zero' ? 'active' : ''}`} onClick={() => go('zero')}><span>＋ 새 URL 추가 / 스캔</span></button>
          </div>
          <div className="mt-3 border-t border-line pt-2.5">
            <button className={`nav-item ${screen === 'report' ? 'active' : ''}`} onClick={() => (app.latestResultId ? void openResult(app.latestResultId) : go('report'))}><span>🧾 최근 실행 리포트</span></button>
            <button className={`nav-item ${screen === 'settings' ? 'active' : ''}`} onClick={() => go('settings')}><span>⚙️ 설정 (AI · 엔진)</span></button>
          </div>
        </nav>

        <main ref={main} className="min-w-0 flex-1 overflow-y-auto p-5">
          <RunBanner />
          {screen === 'zero' && <Zero />}
          {screen === 'dashboard' && <Dashboard />}
          {screen === 'workspace' && site && <Workspace key={site.id} site={site} />}
          {screen === 'report' && <Report />}
          {screen === 'settings' && <SettingsScreen />}
        </main>
      </div>
      <Toast />
    </div>
  );
}
