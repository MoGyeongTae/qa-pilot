import { existsSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type Page } from 'playwright';
import type { StorageState } from './storageState.js';
import { VIEWPORTS, type ViewportKind } from './types.js';
import { isAllowedUrl } from './url.js';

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
      const reason = (e as Error).message.split('\n')[0]!;
      // 설치되지 않았을 때 Playwright가 붙이는 사용자 폴더의 긴 경로는 안내를 가리므로 뺀다.
      errors.push(`${channel ?? 'chromium'}: ${/distribution '.*' is not found/.test(reason) ? '설치되지 않음' : reason}`);
    }
  }
  throw new Error(`실행할 브라우저를 찾지 못했습니다. Chrome 또는 Edge를 설치해 주세요. 소스에서 실행 중이라면 "npm run setup:browser"로 Chromium을 받을 수도 있습니다. (${errors.join(' / ')})`);
}

/** storage는 메모리의 로그인 상태이거나 그것을 담은 파일의 경로다. 경로에 파일이 없으면 비로그인이다. */
export function contextOptions(viewport: ViewportKind, storage?: StorageState | string): BrowserContextOptions {
  return {
    viewport: VIEWPORTS[viewport],
    ...(viewport === 'mobile' ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
    locale: 'ko-KR',
    acceptDownloads: false,
    serviceWorkers: 'block',
    ...(storage && (typeof storage !== 'string' || existsSync(storage)) ? { storageState: storage } : {}),
  };
}

/** 로그인 상태를 넣지 못했을 때 Playwright가 붙이는 자세한 내용은 버린다. 저장된 값이 들어 있을 수 있다. */
export function newContext(browser: Browser, options: BrowserContextOptions): Promise<BrowserContext> {
  return browser.newContext(options).catch((e: Error) => { throw new Error(e.message.split('\n')[0]); });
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
  /** 창이 닫히면 완료된다. saved=true면 저장까지 끝난 상태. 저장하다 실패했으면 error가 그 이유다. */
  done: Promise<{ saved: boolean; error?: string }>;
}
/** 로그인 상태를 메모리로만 주고받는 저장소. 파일에 쓸지, 어떻게 쓸지는 save를 만든 쪽이 정한다. */
export interface LoginStorage {
  /** 창을 열 때 넣을 기존 로그인 상태 */
  state?: StorageState;
  /** 창이 닫히거나 브라우저가 꺼져도 마지막 상태를 저장할지. 기본은 true이고, false면 save()를 불렀을 때만 저장한다. */
  saveOnClose?: boolean;
  save(state: StorageState): Promise<void>;
}
/** 경로에 평문 JSON으로 저장한다. */
const fileStorage = (path: string): LoginStorage['save'] => async (state) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, JSON.stringify(state), { mode: 0o600 });
  await rename(`${path}.tmp`, path);
};

/** 사용자가 직접 로그인할 수 있는 창을 띄운다. 창을 그냥 닫아도 saveOnClose가 false가 아니면 마지막 상태를 저장한다. storage가 경로이면 그 파일에, 아니면 save로 저장한다. */
export async function openLoginSession(url: string, storage: LoginStorage | string, options: { headless?: boolean } = {}): Promise<LoginSession> {
  const browser = await launchBrowser({ headless: options.headless ?? false });
  const persist = typeof storage === 'string' ? fileStorage(storage) : storage.save;
  const saveOnClose = typeof storage === 'string' || storage.saveOnClose !== false;
  let context: BrowserContext;
  let page: Page;
  try {
    context = await newContext(browser, { ...contextOptions('pc', typeof storage === 'string' ? storage : storage.state), serviceWorkers: 'allow' });
    page = await context.newPage();
  } catch (e) {
    await browser.close().catch(() => {});
    throw e;
  }
  let last: StorageState | undefined;
  let visited = false;
  let finished = false;
  let resolveDone!: (v: { saved: boolean; error?: string }) => void;
  const done = new Promise<{ saved: boolean; error?: string }>((r) => (resolveDone = r));

  const poll = setInterval(() => {
    void context.storageState({ indexedDB: true }).then((s) => { if (!finished) last = s; }).catch(() => {});
  }, 1500);
  const finish = async (save: boolean) => {
    if (finished) return;
    finished = true;
    clearInterval(poll);
    let saved = false;
    let error: string | undefined;
    try {
      if (save) last = await context.storageState({ indexedDB: true }).catch(() => last);
      if (save && last && visited) {
        await persist(last);
        saved = true;
      }
    } catch (e) {
      error = (e as Error).message;
      throw e;
    } finally {
      last = undefined;
      await browser.close().catch(() => {});
      resolveDone({ saved, ...(error !== undefined ? { error } : {}) });
    }
  };
  page.on('close', () => {
    if (context.pages().length === 0) void finish(saveOnClose).catch(() => {});
  });
  browser.on('disconnected', () => void finish(saveOnClose).catch(() => {}));
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    visited = true;
  } catch (e) {
    await finish(false);
    throw new Error(`로그인 창에서 사이트를 열지 못했습니다: ${(e as Error).message.split('\n')[0]}`);
  }
  return { save: () => finish(true), cancel: () => finish(false), done };
}
