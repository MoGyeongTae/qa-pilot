import { useState } from 'react';
import type { EnvKind, SiteSummary } from '../../../shared/api';
import { api, useStore } from '../store';
import { ENV_LABEL, Field, Modal } from '../util';

const HINT: Record<EnvKind, string> = { local: 'http://localhost:3000', staging: 'https://staging.example.com', prod: 'https://example.com' };

/** 사이트 직접 등록과 편집에 함께 쓴다. */
export function SiteForm({ site, onClose }: { site?: SiteSummary; onClose: () => void }) {
  const attempt = useStore((s) => s.attempt);
  const openSite = useStore((s) => s.openSite);
  const go = useStore((s) => s.go);
  const [name, setName] = useState(site?.name ?? '');
  const [urls, setUrls] = useState<Record<EnvKind, string>>(() => {
    const init = { local: '', staging: '', prod: '' };
    site?.envs.forEach((e) => (init[e.kind] = e.url));
    return init;
  });
  const [confirmDelete, setConfirmDelete] = useState(false);

  const save = () => attempt(async () => {
    const envs = (Object.keys(urls) as EnvKind[]).filter((k) => urls[k].trim()).map((kind) => ({ kind, url: urls[kind] }));
    if (site) await api.updateSite({ siteId: site.id, name, envs });
    else await openSite((await api.createSite({ name, envs })).siteId);
    onClose();
  });
  return (
    <Modal title={site ? '사이트 설정' : '사이트 직접 등록'} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <Field label="사이트 이름"><input className="input w-full" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="비워 두면 도메인을 사용합니다" /></Field>
        {(['prod', 'staging', 'local'] as const).map((k) => (
          <Field key={k} label={`${ENV_LABEL[k]} URL`}><input className="input w-full font-mono" value={urls[k]} onChange={(e) => setUrls({ ...urls, [k]: e.target.value })} placeholder={HINT[k]} /></Field>
        ))}
        <p className="mb-3 text-[11px] text-dim">QA 실행 중 이동은 선택한 환경의 도메인 안으로 제한됩니다.</p>
        <div className="flex justify-between">
          {site ? (
            <button type="button" className="btn btn-sm btn-danger" onClick={() => {
              if (!confirmDelete) return setConfirmDelete(true);
              void attempt(async () => { await api.deleteSite({ siteId: site.id }); onClose(); go('dashboard'); });
            }}>{confirmDelete ? '정말 삭제 (기록·세션 포함)' : '사이트 삭제'}</button>
          ) : <span />}
          <span className="flex gap-2">
            <button type="button" className="btn btn-sm" onClick={onClose}>취소</button>
            <button className="btn btn-primary btn-sm">{site ? '저장' : '등록'}</button>
          </span>
        </div>
      </form>
    </Modal>
  );
}
