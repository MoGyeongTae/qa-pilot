import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { exportPlaywright, isTooShortToMask, playwrightFileName, type PlaywrightCase, type PlaywrightSession } from '@qa-pilot/core';
import { GUEST, type CacheView, type CaseView, type EnvView, type PlaywrightExclusion, type PlaywrightPreview, type SiteDetail } from '../shared/api';
import type { Store } from './db';
import { codeOf } from './files';
import type { HeadersView } from './headers';
import type { SecretStore } from './secrets';
import type { SessionStore } from './sessions';

/** 내보낼 범위. caseId가 없으면 사이트의 케이스 전부다. */
export interface ExportTarget { siteId: number; envId: number; caseId?: number }
type Built = Omit<PlaywrightPreview, 'id'>;
interface Snapshot { id: string; target: ExportTarget; at: number; code: string; fileName: string }

const SCAN_FAILED = '코드에 인증 헤더 값이 들어 있는지 확인해야 하는데, 등록된 인증 헤더를 읽을 수 없어 내보내지 않았습니다.';
const REOPEN = '미리 본 코드를 찾을 수 없습니다. 창을 닫고 다시 열어 주세요.';
const VIEWPORT = { pc: 'PC', mobile: '모바일' } as const;

/**
 * 저장된 캐시를 Playwright 코드로 내보낸다. 코드는 main에만 두고, 복사와 저장은 미리 본 코드의 id로만 한다.
 * 그래서 renderer는 임의의 내용을 클립보드나 파일에 쓸 수 없다.
 */
export class PlaywrightExporter {
  /** 마지막으로 미리 본 것 하나. 미리보기 창은 한 번에 하나만 열린다. */
  private last: Snapshot | null = null;
  private seq = 0;
  constructor(private store: Store, private sessions: SessionStore, private secrets: SecretStore, private check: (siteId: number) => Promise<unknown>) {}

  async preview(target: ExportTarget): Promise<PlaywrightPreview> {
    const at = Date.now();
    const seq = ++this.seq;
    const built = await this.build(target, at);
    const id = randomUUID();
    // 먼저 부른 것이 늦게 끝나도 나중에 부른 것을 덮지 않는다.
    if (seq === this.seq) this.last = built.code === null ? null : { id, target, at, code: built.code, fileName: built.fileName };
    return { id, ...built };
  }
  /** 미리 본 코드. 그 뒤 캐시, 케이스, 환경, 세션, 설정, 인증 헤더가 바뀌어 지금 만들면 다르면 null이다. */
  async fresh(id: string): Promise<{ code: string; fileName: string } | null> {
    const seen = this.last;
    if (seen?.id !== id) throw new Error(REOPEN);
    const { code } = await this.build(seen.target, seen.at);
    return code === seen.code ? seen : null;
  }
  async write(file: string, code: string): Promise<void> {
    try {
      await writeFile(file, code, 'utf8');
    } catch (e) {
      throw new Error(`파일을 저장하지 못했습니다(${codeOf(e)}). 폴더에 쓸 수 있는지, 다른 프로그램이 파일을 쓰고 있지 않은지 확인한 뒤 다시 저장해 주세요.`);
    }
  }

  private async build({ siteId, envId, caseId }: ExportTarget, at: number): Promise<Built> {
    const { env_key: envKey, site_id: owner } = this.store.getEnv(envId);
    if (owner !== siteId) throw new Error('환경이 이 사이트에 속하지 않습니다.');
    await this.check(siteId);
    const headers = await this.readHeaders(siteId);
    const keys = await this.secrets.scan();
    // 여기부터는 기다리지 않으므로 DB에서 읽은 것끼리 어긋나지 않는다.
    const site = this.store.getSite(siteId);
    const env = site.envs.find((e) => e.id === envId);
    if (!env || env.key !== envKey) throw new Error('환경을 찾을 수 없습니다. 이미 삭제되었을 수 있습니다.');
    const settings = this.store.getSettings();

    const cases: PlaywrightCase[] = [];
    const source = new Map<PlaywrightCase, CaseView>();
    const excluded: PlaywrightExclusion[] = [];
    let uncached = 0;
    for (const suite of site.suites) for (const c of suite.cases) {
      if (caseId !== undefined && c.id !== caseId) continue;
      const skip = (reason: string, viewport: CacheView['viewport'] | null = null) => excluded.push({ code: c.code, title: c.title, viewport, reason });
      const ready = c.caches.filter((x) => x.ready);
      if (!ready.length) {
        uncached++;
        // 화면 크기마다 이유가 다르면 어느 쪽인지 적는다.
        skip(new Set(c.caches.map((x) => x.note)).size === 1 ? c.caches[0]!.note! : c.caches.map((x) => `${VIEWPORT[x.viewport]}: ${x.note}`).join(' '));
        continue;
      }
      if (c.rulesDamaged) { skip('저장된 예상 오류 규칙이 손상되었습니다. 케이스 편집에서 다시 등록해 주세요.'); continue; }
      const session = sessionOf(c, site, env, headers.get(env.key)!);
      if (typeof session === 'string') { skip(session); continue; }
      for (const x of c.caches) if (!x.ready && this.store.hasCacheRow(c.id, x.viewport)) skip(x.note ?? '저장된 캐시를 쓸 수 없습니다.', x.viewport);
      for (const { viewport, steps } of this.store.previewCache(c.id)) {
        const item: PlaywrightCase = { suite: suite.name, code: c.code, title: c.title, viewport, steps: steps.map((s) => s.step), expectedErrors: c.expectedErrors, session };
        cases.push(item);
        source.set(item, c);
      }
    }
    if (caseId !== undefined && !cases.length && !excluded.length) throw new Error('케이스를 찾을 수 없습니다. 이미 삭제되었을 수 있습니다.');

    const fileName = playwrightFileName(site.name, caseId === undefined ? env.name : (cases[0]?.code ?? ''));
    const values = [...headers.values()].flatMap((m) => [...m.values()].flatMap((h) => h.values));
    const out = exportPlaywright({
      siteName: site.name, envName: env.name, baseUrl: env.url, at, fileName, timeoutMs: settings.timeoutSec * 1000, cases,
      policy: { failOnHardErrors: settings.failOnHardErrors, failOn4xx: settings.failOn4xx, failOnConsoleError: settings.failOnConsoleError },
    }, { headerValues: values, apiKeys: keys.values });
    for (const { item, reason } of out.excluded) { const c = source.get(item)!; excluded.push({ code: c.code, title: c.title, viewport: item.viewport, reason }); }

    const notices = [
      ...(out.included.some((c) => c.session) ? ['실행하려면 로그인 상태나 인증 헤더 값을 환경 변수로 넣어야 합니다. 필요한 이름은 코드 맨 위에 있습니다. 쿠키와 헤더 값은 코드에 넣지 않습니다.'] : []),
      ...(env.production && out.code ? ['운영 환경의 주소가 들어 있습니다. 실행하면 실제 서비스에서 조작합니다.'] : []),
      ...(values.some(isTooShortToMask) ? ['등록된 인증 헤더 중에 6자보다 짧은 값이 있습니다. 흔한 글자와 구분할 수 없어 입력값 전체가 같을 때만 제외합니다. 저장하기 전에 코드를 확인해 주세요.'] : []),
      ...(keys.unread ? [`저장된 API Key ${keys.unread}개를 열 수 없어, 코드에 그 값이 들어 있는지는 확인하지 못했습니다.`] : []),
    ];
    return { code: out.code, fileName, envName: env.name, cases: new Set(out.included.map((c) => source.get(c)!.id)).size, tests: out.included.length, uncached, excluded, notices };
  }

  /** 이 사이트의 모든 환경과 세션에 등록된 인증 헤더. 읽을 수 없는 것이 있으면 던진다. 보관 기한이 지난 것도 값은 비밀이므로 읽는다. */
  private async readHeaders(siteId: number): Promise<Map<string, Map<string, { names: string[]; values: string[] }>>> {
    const profiles = this.store.profiles(siteId);
    const problems: string[] = [];
    const all = await Promise.all(this.store.listEnvs(siteId).map(async (env) => [env.env_key, new Map(await Promise.all(profiles.map(async (p) => {
      const { view, headers } = await this.sessions.openHeaders({ siteId, envKey: env.env_key, profileKey: p.profile_key });
      if (unreadable(view)) problems.push(`${env.name} 환경의 '${p.name}' 세션: ${view.note}`);
      return [p.profile_key, { names: headers.map((h) => h.name), values: headers.map((h) => h.value) }] as const;
    })))] as const));
    if (problems.length) throw new Error([SCAN_FAILED, ...problems.sort()].join('\n'));
    return new Map(all);
  }
}

const unreadable = (view: HeadersView) => view.status !== 'none' && view.status !== 'ready';

/** 이 케이스를 실행할 세션. 비로그인이면 null, 정할 수 없으면 이유다. */
function sessionOf(c: CaseView, site: SiteDetail, env: EnvView, headers: ReadonlyMap<string, { names: string[] }>): PlaywrightSession | null | string {
  const s = c.session;
  if (s.kind === 'missing') return `가져온 파일에 적힌 세션('${s.name}')을 찾지 못했습니다. 케이스 편집에서 세션을 다시 골라 주세요.`;
  if (s.kind === 'deleted') return '지정한 세션이 삭제되었습니다. 케이스 편집에서 세션을 다시 골라 주세요.';
  const key = s.kind === 'guest' ? GUEST : s.kind === 'profile' ? s.key : env.sessionKey;
  if (key === GUEST) return null;
  const profile = site.profiles.find((p) => p.key === key);
  if (!profile) return `${env.name} 환경에서 고른 세션이 삭제되었습니다. 세션을 다시 골라 주세요.`;
  const login = env.sessions.find((x) => x.profileKey === key)!.login.status !== 'none';
  const headerNames = headers.get(key)?.names ?? [];
  if (!login && !headerNames.length) return `${env.name} 환경의 '${profile.name}' 세션에 로그인 상태도 인증 헤더도 없습니다. 로그인하거나 인증 헤더를 등록해 주세요.`;
  return { id: key, name: profile.name, login, headerNames };
}
