import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright';

/**
 * 내보낸 `.spec.ts`를 저장소 밖의 임시 폴더에서 실제 `tsc`와 `playwright test`로 확인한다.
 * 설치된 playwright가 테스트 러너를 함께 제공하므로, `@playwright/test`는 그것을 다시 내보내는 작은 패키지로 대신한다.
 */
const require = createRequire(import.meta.url);
const playwright = dirname(require.resolve('playwright/package.json'));
const tsc = join(dirname(require.resolve('typescript/package.json')), 'bin/tsc');
const types = dirname(dirname(require.resolve('@types/node/package.json')));
const slash = (s: string) => s.replaceAll('\\', '/');

function run(args: string[], cwd: string, env: Record<string, string | undefined>): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env: { ...process.env, ...env }, windowsHide: true });
    let [out, err] = ['', ''];
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

export interface SpecResult { file: string; title: string; group: string; status: string; error: string }
interface Suite { title: string; file: string; suites?: Suite[]; specs?: { title: string; file: string; tests: { results: { status: string; errors: { message?: string }[] }[] }[] }[] }

export function workspace(workers = 4) {
  const dir = mkdtempSync(join(tmpdir(), 'qa-pilot-spec-'));
  const pkg = join(dir, 'node_modules/@playwright/test');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@playwright/test', main: 'index.js', types: 'index.d.ts' }));
  writeFileSync(join(pkg, 'index.js'), `module.exports = require(${JSON.stringify(join(playwright, 'test.js'))});`);
  writeFileSync(join(pkg, 'index.d.ts'), `export * from ${JSON.stringify(slash(join(playwright, 'test')))};\nexport { default } from ${JSON.stringify(slash(join(playwright, 'test')))};`);
  const channel = existsSync(chromium.executablePath()) ? undefined : 'chrome';
  /** 사용자의 설정이 앱과 다를 때도 같은지 보려고 일부러 다른 값을 넣는다. */
  writeFileSync(join(dir, 'playwright.config.js'), `module.exports = { testDir: ${JSON.stringify(dir)}, workers: ${workers}, fullyParallel: true, retries: 1, use: { ${channel ? `channel: '${channel}', ` : ''}testIdAttribute: 'data-qa', viewport: { width: 500, height: 500 }, locale: 'en-US', isMobile: true, storageState: { cookies: [{ name: 'config', value: '1', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] } } };`);
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, noEmit: true, skipLibCheck: true, noUnusedLocals: true, noUnusedParameters: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, erasableSyntaxOnly: true, noImplicitReturns: true, types: ['node'], typeRoots: [slash(types)] },
    include: ['*.spec.ts'],
  }));
  return {
    dir,
    write: (name: string, code: string) => writeFileSync(join(dir, name), code),
    /** 타입 오류. 없으면 빈 문자열 */
    typecheck: async () => { const r = await run([tsc, '-p', dir, '--pretty', 'false'], dir, {}); return r.code === 0 ? '' : r.out + r.err || `종료 코드 ${r.code}`; },
    /** 종료 코드만으로는 왜 실패했는지 알 수 없으므로 테스트마다 상태와 이유를 돌려준다. */
    test: async (files: string[] = [], env: Record<string, string | undefined> = {}): Promise<{ results: SpecResult[]; raw: string }> => {
      const r = await run([join(playwright, 'cli.js'), 'test', ...files, '--reporter=json'], dir, { FORCE_COLOR: '0', BASE_URL: undefined, ...env });
      const start = r.out.indexOf('{');
      if (start < 0) throw new Error(`playwright test가 결과를 내지 않았습니다: ${r.out}${r.err}`);
      const report = JSON.parse(r.out.slice(start)) as { suites: Suite[]; errors: { message?: string }[] };
      if (report.errors.length) throw new Error(report.errors.map((e) => e.message).join('\n'));
      const walk = (s: Suite, path: string[]): SpecResult[] => [
        ...(s.specs ?? []).map((x) => {
          const results = x.tests.flatMap((t) => t.results);
          return { file: x.file, title: x.title, group: path.join(' › '), status: results.length === 1 ? results[0]!.status : `${results.length}번 실행함`, error: results.flatMap((y) => y.errors.map((e) => (e.message ?? '').replace(/\u001b\[[\d;]*m/g, ''))).join('\n') };
        }),
        ...(s.suites ?? []).flatMap((x) => walk(x, [...path, x.title])),
      ];
      return { results: report.suites.flatMap((s) => walk(s, [])), raw: r.out + r.err };
    },
    close: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
  };
}
