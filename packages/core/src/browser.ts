import { existsSync } from 'node:fs';
import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type Page } from 'playwright';
import { VIEWPORTS, type ViewportKind } from './types.js';
import { hostKey, isAllowedUrl } from './url.js';

/**
 * Playwright 번들 Chromium이 있으면 그것을, 없으면 PC에 설치된 Chrome → Edge 순으로 쓴다.
 * 따라서 브라우저를 따로 내려받지 않아도 동작한다.
 */
export async function launchBrowser(options: { headless: boolean; slowMo?: number }): Promise<Browser> {
  const base = { ...options, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false };
  const attempts: (string | undefined)[] = [];
  if (existsSync(chromium.executablePath())) attempts.push(undefined);
  attempts.push('chrome', 'msedge');
  const errors: string[] = [];
  for (const channel of attempts) {
    try {
      return await chromium.launch(channel ? { ...base, channel } : base);
    } catch (e) {
      errors.push(`${channel ?? 'chromium'}: ${(e as Error).message.split('\n')[0]}`);
    }
  }
  throw new Error(`실행할 브라우저를 찾지 못했습니다. Chrome을 설치하거나 "npm run setup:browser"를 실행해 주세요. (${errors.join(' / ')})`);
}

export function contextOptions(viewport: ViewportKind, storageStatePath?: string): BrowserContextOptions {
  return {
    viewport: VIEWPORTS[viewport],
    ...(viewport === 'mobile' ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
    locale: 'ko-KR',
    acceptDownloads: false,
    serviceWorkers: 'block',
    ...(storageStatePath && existsSync(storageStatePath) ? { storageState: storageStatePath } : {}),
  };
}

/** 메인 프레임의 이동을 등록된 호스트로 제한한다. 리다이렉트는 가로챌 수 없으므로 호출자가 최종 URL도 확인해야 한다. */
export async function guardNavigation(context: BrowserContext, allowedHosts: readonly string[], onBlocked?: (url: string) => void): Promise<void> {
  await context.route('**/*', async (route) => {
    const request = route.request();
    if (request.isNavigationRequest()) {
      let isMain = true;
      try {
        isMain = request.frame().parentFrame() === null;
      } catch {
        /* 새 창의 첫 요청은 아직 프레임이 없다 → 메인으로 취급 */
      }
      if (isMain && !isAllowedUrl(request.url(), allowedHosts)) {
        onBlocked?.(request.url());
        return route.abort('aborted').catch(() => {});
      }
    }
    return route.fallback().catch(() => {});
  });
}

export async function settle(page: Page, timeout = 2500): Promise<void> {
  await page.waitForLoadState('domcontentloaded', { timeout }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout }).catch(() => {});
}

export interface LoginSession {
  /** 지금까지의 로그인 상태를 저장하고 창을 닫는다. */
  save(): Promise<void>;
  cancel(): Promise<void>;
  /** 창이 닫히면 완료된다. saved=true면 파일이 저장된 상태. */
  done: Promise<{ saved: boolean }>;
}

/** 사용자가 직접 로그인할 수 있는 창을 띄운다. 창을 그냥 닫아도 마지막 상태를 저장한다. */
export async function openLoginSession(url: string, storageStatePath: string, options: { headless?: boolean } = {}): Promise<LoginSession> {
  const browser = await launchBrowser({ headless: options.headless ?? false });
  const context = await browser.newContext({ ...contextOptions('pc', storageStatePath), serviceWorkers: 'allow' });
  const page = await context.newPage();
  const { writeFile, mkdir, rename } = await import('node:fs/promises');
  const { dirname } = await import('node:path');
  type State = Awaited<ReturnType<BrowserContext['storageState']>>;
  let last: State | undefined;
  let visited = false;
  let finished = false;
  let resolveDone!: (v: { saved: boolean }) => void;
  const done = new Promise<{ saved: boolean }>((r) => (resolveDone = r));

  const poll = setInterval(() => {
    void context.storageState({ indexedDB: true }).then((s) => (last = s)).catch(() => {});
  }, 1500);
  const finish = async (save: boolean) => {
    if (finished) return;
    finished = true;
    clearInterval(poll);
    let saved = false;
    try {
      if (save) last = await context.storageState({ indexedDB: true }).catch(() => last);
      if (save && last && visited) {
        await mkdir(dirname(storageStatePath), { recursive: true });
        const tmp = `${storageStatePath}.tmp`;
        await writeFile(tmp, JSON.stringify(last), { mode: 0o600 });
        await rename(tmp, storageStatePath);
        saved = true;
      }
    } finally {
      await browser.close().catch(() => {});
      resolveDone({ saved });
    }
  };
  page.on('close', () => {
    if (context.pages().length === 0) void finish(true).catch(() => {});
  });
  browser.on('disconnected', () => void finish(true).catch(() => {}));
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    visited = true;
  } catch (e) {
    await finish(false);
    throw new Error(`로그인 창에서 사이트를 열지 못했습니다: ${(e as Error).message.split('\n')[0]}`);
  }
  return { save: () => finish(true), cancel: () => finish(false), done };
}

export { hostKey };
