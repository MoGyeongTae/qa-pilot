import { Dashboard } from './screens/Dashboard';
import { Report } from './screens/Report';
import { SettingsScreen } from './screens/Settings';
import { Workspace } from './screens/Workspace';
import { Zero } from './screens/Zero';
import { api, useStore } from './store';
import { ENV_LABEL, hostOf, Progress, SiteIcon } from './util';

const PROVIDER = { anthropic: 'Claude', gemini: 'Gemini', openai: 'OpenAI 호환' } as const;

export function App() {
  const s = useStore();
  if (!s.app) return <div className="flex h-full items-center justify-center text-dim">불러오는 중...</div>;
  const { app, screen, site } = s;
  const env = site?.envs.find((e) => e.id === s.envId);
  const path = {
    zero: app.sites.length ? '새 URL 추가 — 스캔하면 사이트 카테고리로 자동 등록' : '시작하기 — 등록된 사이트 없음',
    dashboard: `통합 대시보드 — ${app.sites.length}개 사이트 관리 중`,
    workspace: site ? `${site.name}${env ? ` — ${ENV_LABEL[env.kind]} (${hostOf(env.url)})` : ''}` : '',
    report: s.result ? `실행 리포트 — ${s.resultRun?.siteName} / ${s.result.caseCode}` : '실행 리포트',
    settings: '설정 — 로컬 전용 BYOK 및 실행 안전장치',
  }[screen];
  const ready = app.hasKey[app.settings.provider] || (app.settings.provider === 'openai' && !!app.settings.openaiBaseUrl);

  return (
    <div className="flex h-full flex-col">
      <header className="drag flex h-10 shrink-0 items-center justify-between gap-3 border-b border-line bg-bar pl-4 pr-[150px]">
        <div className="flex items-center gap-1.5 text-xs font-bold">QA Pilot <span className="badge b-info text-[10px]">v{app.version} MVP</span></div>
        <div className="truncate font-mono text-xs text-dim">{path}</div>
        <span className={`badge font-medium ${ready ? 'b-ok' : 'b-warn'}`}>
          <span className="size-1.5 rounded-full bg-current" />{PROVIDER[app.settings.provider]} · {ready ? '준비됨' : 'API Key 필요'}
        </span>
      </header>

      <div className="flex min-h-0 flex-1">
        <nav aria-label="주 메뉴" className={`flex w-[215px] shrink-0 flex-col justify-between overflow-y-auto border-r border-line bg-panel px-3 py-4 ${app.sites.length ? '' : 'opacity-55'}`}>
          <div>
            <div className="nav-title !mt-0">개요</div>
            <button className={`nav-item ${screen === 'dashboard' ? 'active' : ''}`} onClick={() => s.go('dashboard')}><span>📊 통합 대시보드</span></button>
            <div className="nav-title">내 사이트 (자동 카테고리)</div>
            {app.sites.map((x) => (
              <button key={x.id} className={`nav-item ${screen === 'workspace' && site?.id === x.id ? 'active' : ''}`} onClick={() => void s.openSite(x.id)}>
                <span className="flex min-w-0 items-center gap-[7px]"><SiteIcon site={x} /><span className="truncate">{x.name}</span></span>
                {x.executed > 0
                  ? <span className={`badge font-mono text-[10px] ${x.passed === x.executed ? 'b-ok' : 'b-err'}`}>{x.passed}/{x.executed}</span>
                  : <span className="badge b-muted font-mono text-[10px]">{x.caseCount}</span>}
              </button>
            ))}
            <button className={`nav-item text-dim ${screen === 'zero' ? 'active' : ''}`} onClick={() => s.go('zero')}><span>＋ 새 URL 추가 / 스캔</span></button>
          </div>
          <div className="mt-3 border-t border-line pt-2.5">
            <button className={`nav-item ${screen === 'report' ? 'active' : ''}`} onClick={() => (app.latestResultId ? void s.openResult(app.latestResultId) : s.go('report'))}><span>🧾 최근 실행 리포트</span></button>
            <button className={`nav-item ${screen === 'settings' ? 'active' : ''}`} onClick={() => s.go('settings')}><span>⚙️ 설정 (API · 엔진)</span></button>
          </div>
        </nav>

        <main className="min-w-0 flex-1 overflow-y-auto p-5">
          {s.run && (
            <div className="card mb-3 p-3.5">
              <div className="flex items-center justify-between gap-3 text-xs font-semibold">
                <span className="truncate">실행 중 ({s.run.index}/{s.run.total}): {s.run.siteName} · {s.run.caseCode} {s.run.caseTitle}</span>
                <span className="flex items-center gap-2">
                  <span className="badge b-info">{s.run.headed ? 'Headed' : 'Headless'} 실행 중</span>
                  <button className="btn btn-sm btn-danger" onClick={() => void s.attempt(() => api.cancelRun())}>■ 중지</button>
                </span>
              </div>
              <Progress percent={Math.round(((s.run.index - 0.5) / s.run.total) * 100)} />
              <div className="truncate text-[11px] text-dim">{s.run.viewport === 'pc' ? 'PC' : '모바일'} · {s.run.stepTitle}</div>
            </div>
          )}
          {screen === 'zero' && <Zero />}
          {screen === 'dashboard' && <Dashboard />}
          {screen === 'workspace' && site && <Workspace key={site.id} site={site} />}
          {screen === 'report' && <Report />}
          {screen === 'settings' && <SettingsScreen />}
        </main>
      </div>
      {s.toast && (
        <div role="alert" className={`fixed bottom-5 left-1/2 z-30 max-w-xl -translate-x-1/2 rounded-lg px-4 py-2.5 text-xs font-medium text-white shadow-lg select-text ${s.toast.kind === 'ok' ? 'bg-ink' : 'bg-err'}`}>{s.toast.text}</div>
      )}
    </div>
  );
}
