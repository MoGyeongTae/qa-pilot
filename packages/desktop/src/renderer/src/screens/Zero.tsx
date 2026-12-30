import { useState } from 'react';
import { api, useStore } from '../store';
import { Progress } from '../util';
import { ContextTags } from '../components/Badges';
import { SiteForm } from '../components/SiteForm';

const STEPS = [
  ['STEP 1 · 토큰 0원', '코드 크롤링 & 압축', 'Playwright가 라우트·버튼·폼·API만 추출해 중복 제거'],
  ['STEP 2 · LLM 1회', '한글 체크리스트 생성', '자동 생성된 QA 케이스를 사람이 10초 검수·수정'],
  ['STEP 3 · 자동 카테고리', '실행 · 에러 수집 · 누적', '사이트별로 히스토리·스크린샷·API 오류 자동 관리'],
];
const globs = (s: string) => s.split(/[\s,]+/).filter(Boolean);

export function Zero() {
  const scan = useStore((s) => s.scan);
  const app = useStore((s) => s.app);
  const attempt = useStore((s) => s.attempt);
  const notify = useStore((s) => s.notify);
  const openSite = useStore((s) => s.openSite);
  const go = useStore((s) => s.go);
  const [url, setUrl] = useState('');
  const [include, setInclude] = useState('');
  const [exclude, setExclude] = useState('');
  const [busy, setBusy] = useState(app?.scanning ?? false);
  const [adding, setAdding] = useState(false);
  const scanning = busy || !!app?.scanning;

  const start = async () => {
    setBusy(true);
    useStore.setState({ scan: { stage: 'crawl', percent: 4, message: '브라우저 준비 중...', detail: url } });
    const r = await attempt(() => api.scan({ url, include: globs(include), exclude: globs(exclude) }));
    useStore.setState({ scan: null });
    setBusy(false);
    if (!r) return void useStore.getState().refresh();
    await openSite(r.siteId);
    if (r.draftError) notify('err', `사이트는 등록했지만 초안을 만들지 못했습니다: ${r.draftError}`);
  };

  return (
    <div className="flex min-h-[calc(100vh-90px)] flex-col items-center justify-center px-3 py-5 text-center">
      <div className="mb-3.5 flex size-12 items-center justify-center rounded-xl bg-info-soft text-[22px]">⚡</div>
      <h1 className="mb-1.5 text-lg font-bold">테스트할 웹 주소를 입력해 시작하세요</h1>
      <p className="mb-[22px] max-w-[440px] text-dim">테스트 코드를 따로 짜지 않아도 됩니다. URL을 입력하면 구조를 스캔해 한글 QA 체크리스트 초안을 만들고, 사이트 카테고리로 자동 관리합니다.</p>

      <form className="mb-3 flex w-full max-w-[520px] gap-2" onSubmit={(e) => { e.preventDefault(); void start(); }}>
        <input className="input flex-1 px-3 py-2.5 font-mono" aria-label="사이트 URL" autoFocus value={url} disabled={scanning} onChange={(e) => setUrl(e.target.value)} placeholder="http://localhost:3000 또는 https://example.com" />
        <button className="btn btn-primary" disabled={scanning || !url.trim()}>URL 스캔 &amp; 시작</button>
      </form>
      <div className="mb-3 flex flex-wrap justify-center gap-1.5">
        {['http://localhost:3000', 'http://localhost:5173'].map((u) => (
          <button key={u} className="rounded-full border border-dashed border-line bg-surface px-2.5 py-1 text-[11px] text-dim hover:bg-hover" disabled={scanning} onClick={() => setUrl(u)}>{u.replace('http://', '')} (로컬 개발)</button>
        ))}
        <button className="rounded-full border border-dashed border-line bg-surface px-2.5 py-1 text-[11px] text-dim hover:bg-hover" onClick={() => setAdding(true)}>+ 사이트 직접 등록</button>
      </div>

      {scan || scanning ? (
        <div className="card mt-2 w-full max-w-[520px] p-3.5 text-left" aria-live="polite">
          <div className="flex justify-between text-xs font-semibold"><span>{scan?.message ?? '스캔 진행 중...'}</span><span className="font-mono">{scan?.percent ?? 0}%</span></div>
          <Progress label="스캔 진행률" percent={scan?.percent ?? 0} />
          <div className="flex items-center justify-between gap-3 text-[11px] text-dim">
            <span className="min-w-0"><span className="block truncate">{scan?.detail}</span>{scan?.target && <span className="mt-1 flex items-center gap-1.5">스캔에 쓰는 세션 <ContextTags {...(scan.target.envName === null ? {} : { env: scan.target.envName })} session={scan.target.session} /></span>}</span>
            <button className="btn btn-sm" onClick={() => void api.cancelScan()}>취소</button>
          </div>
        </div>
      ) : (
        <>
          <details className="mb-5 w-full max-w-[520px] text-left text-[11px] text-dim">
            <summary className="cursor-pointer text-center">경로 필터 (선택)</summary>
            <div className="mt-2 grid grid-cols-2 gap-2">
              <input className="input font-mono" aria-label="포함할 경로" value={include} onChange={(e) => setInclude(e.target.value)} placeholder="포함: /shop/**, /cart" />
              <input className="input font-mono" aria-label="제외할 경로" value={exclude} onChange={(e) => setExclude(e.target.value)} placeholder="제외: /admin/**" />
            </div>
          </details>
          <div className="grid w-full max-w-[560px] grid-cols-3 gap-2.5 text-left">
            {STEPS.map(([n, t, d]) => (
              <div key={n} className="card p-3">
                <div className="mb-1 text-[10px] font-bold text-info">{n}</div>
                <div className="mb-0.5 text-xs font-semibold">{t}</div>
                <div className="text-[11px] text-dim">{d}</div>
              </div>
            ))}
          </div>
          {app?.llm.problem && (
            <p className="mt-4 text-[11px] text-dim">체크리스트 자동 생성과 실행에는 API Key 또는 이 PC에 설치된 AI CLI가 필요합니다. <button className="link" onClick={() => go('settings')}>설정에서 연결 →</button></p>
          )}
        </>
      )}
      {adding && <SiteForm onClose={() => setAdding(false)} />}
    </div>
  );
}
