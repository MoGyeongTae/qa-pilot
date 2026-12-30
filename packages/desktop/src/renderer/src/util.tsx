import type { ReactNode } from 'react';
import type { EnvKind, ExecutionMode, ResultStatus, SiteSummary, StatusChange, ViewportKind } from '../../shared/api';

export const ENV_LABEL: Record<EnvKind, string> = { local: 'Local', staging: 'Staging', prod: 'Prod' };
export const VIEWPORT_LABEL: Record<ViewportKind, string> = { pc: 'PC (1440×900)', mobile: '모바일 (390×844)' };
export const STATUS: Record<ResultStatus, { label: string; cls: string }> = {
  running: { label: '실행 중', cls: 'b-info' }, passed: { label: '통과', cls: 'b-ok' }, failed: { label: '실패', cls: 'b-err' },
  blocked: { label: '검증 불가', cls: 'b-warn' }, error: { label: '실행 오류', cls: 'b-err' }, max_steps: { label: '스텝 초과', cls: 'b-warn' },
  timeout: { label: '시간 초과', cls: 'b-warn' }, cancelled: { label: '취소됨', cls: 'b-muted' },
};
/** 실행 방식 표시. AI가 쓴 비용이 있었는지를 뜻한다. */
export const MODE: Record<ExecutionMode, { label: string; cls: string }> = { ai: { label: 'AI 실행', cls: 'b-warn' }, cached: { label: '캐시 0토큰', cls: 'b-info' }, 'self-healed': { label: 'Self-Healed', cls: 'b-info' } };
/** 캐시로 실행했어도 자가복구로 AI를 불렀으면 0토큰이 아니다. */
export const modeOf = (mode: ExecutionMode, usedAi: boolean) => (mode === 'cached' && usedAi ? { label: '캐시 + AI 복구 시도', cls: 'b-warn' } : MODE[mode]);
/** 직전 결과와 비교한 상태 변화. 자가복구와 헷갈리지 않도록 '복구'라는 말을 쓰지 않는다. */
export const CHANGE: Record<StatusChange, { label: string; cls: string; hint: string }> = {
  new_failure: { label: '신규 실패', cls: 'b-alert', hint: '비교 기준에서는 통과했지만 이번에는 통과하지 못했습니다.' },
  now_passing: { label: '통과 전환', cls: 'b-ok', hint: '비교 기준에서는 통과하지 못했지만 이번에는 통과했습니다.' },
  still_failing: { label: '지속 실패', cls: 'b-err', hint: '비교 기준과 이번 모두 통과하지 못했습니다.' },
  first: { label: '신규', cls: 'b-plain', hint: '이 환경·화면 크기에서 처음 완료한 결과입니다.' },
  no_target: { label: '비교 대상 없음', cls: 'b-plain', hint: '비교 기준에서 이 케이스의 결과를 찾을 수 없습니다.' },
};
export const hostOf = (url: string) => { try { return new URL(url).host; } catch { return url; } };
export const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}초`;

export function ago(ms: number | null): string {
  if (!ms) return '실행 기록 없음';
  const min = Math.floor((Date.now() - ms) / 60_000);
  if (min < 1) return '방금 전';
  if (min < 60) return `${min}분 전`;
  if (min < 24 * 60) return `${Math.floor(min / 60)}시간 전`;
  return new Date(ms).toLocaleDateString('ko-KR');
}

export function SiteIcon({ site, size = 18 }: { site: Pick<SiteSummary, 'name' | 'favicon'>; size?: number }) {
  if (site.favicon) return <img src={site.favicon} alt="" width={size} height={size} className="shrink-0 rounded-[5px]" />;
  return (
    <span aria-hidden className="inline-flex shrink-0 items-center justify-center rounded-[5px] bg-info-soft text-[10px] font-bold text-info" style={{ width: size, height: size }}>
      {[...site.name][0] ?? '?'}
    </span>
  );
}

export function Header({ title, sub, children }: { title: ReactNode; sub: ReactNode; children?: ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2.5">
      <div className="min-w-0">
        <h1 className="flex items-center gap-2 text-base font-bold">{title}</h1>
        <p className="mt-0.5 text-xs text-dim">{sub}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}

export function Progress({ percent }: { percent: number }) {
  return (
    <div role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} className="my-2 h-1.5 overflow-hidden rounded-full bg-line">
      <div className="h-full bg-info transition-[width] duration-300" style={{ width: `${percent}%` }} />
    </div>
  );
}

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="fixed inset-0 z-20 flex items-center justify-center bg-scrim p-6" onMouseDown={(e) => e.target === e.currentTarget && onClose()} onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={title} className="max-h-full w-full max-w-lg overflow-auto rounded-[10px] border border-line bg-surface p-5 shadow-xl">
        <h2 className="mb-3.5 text-sm font-bold">{title}</h2>
        {children}
      </div>
    </div>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="mb-2.5 block text-[11px] text-dim">
      <span className="mb-1 block">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-[10.5px] leading-snug">{hint}</span>}
    </label>
  );
}
