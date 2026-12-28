import type { ReactNode } from 'react';
import type { EnvKind, ResultStatus, SiteSummary, ViewportKind } from '../../shared/api';

export const ENV_LABEL: Record<EnvKind, string> = { local: 'Local', staging: 'Staging', prod: 'Prod' };
export const VIEWPORT_LABEL: Record<ViewportKind, string> = { pc: 'PC (1440×900)', mobile: '모바일 (390×844)' };
export const STATUS: Record<ResultStatus, { label: string; cls: string }> = {
  running: { label: '실행 중', cls: 'b-info' }, passed: { label: '통과', cls: 'b-ok' }, failed: { label: '실패', cls: 'b-err' },
  blocked: { label: '검증 불가', cls: 'b-warn' }, error: { label: '실행 오류', cls: 'b-err' }, max_steps: { label: '스텝 초과', cls: 'b-warn' },
  timeout: { label: '시간 초과', cls: 'b-warn' }, cancelled: { label: '취소됨', cls: 'b-muted' },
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

const COLORS = ['#2563eb', '#7c3aed', '#b45309', '#0f766e', '#be185d'];
export function SiteIcon({ site, size = 18 }: { site: Pick<SiteSummary, 'id' | 'name' | 'favicon'>; size?: number }) {
  if (site.favicon) return <img src={site.favicon} alt="" width={size} height={size} className="shrink-0 rounded-[5px]" />;
  const color = COLORS[site.id % COLORS.length]!;
  return (
    <span aria-hidden className="inline-flex shrink-0 items-center justify-center rounded-[5px] text-[10px] font-bold" style={{ width: size, height: size, color, background: `${color}22` }}>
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
    <div role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} className="my-2 h-1.5 overflow-hidden rounded-full bg-gray-200">
      <div className="h-full bg-info transition-[width] duration-300" style={{ width: `${percent}%` }} />
    </div>
  );
}

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="fixed inset-0 z-20 flex items-center justify-center bg-black/30 p-6" onMouseDown={(e) => e.target === e.currentTarget && onClose()} onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={title} className="max-h-full w-full max-w-lg overflow-auto rounded-[10px] border border-line bg-white p-5 shadow-xl">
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
