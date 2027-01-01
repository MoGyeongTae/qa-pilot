// Windows 설치형과 포터블 exe를 release/에 만든다.
// 먼저 이전 산출물을 모두 지우고 한 단계라도 실패하면 멈춘다. 그래서 release/에 exe가 있으면 이번 소스로 만든 것이다.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const desktop = join(root, 'packages/desktop');
const release = join(root, 'release');
const { version } = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'));

if (process.platform !== 'win32') throw new Error('Windows에서만 실행할 수 있습니다.');
const npm = process.env.npm_execpath;
if (!npm) throw new Error('npm run dist:win으로 실행해 주세요.');

// tsc는 지운 소스의 옛 결과를 남긴다. 함께 들어가지 않게 빌드 결과도 지운다.
for (const dir of [release, join(root, 'packages/core/dist'), join(desktop, 'out')]) rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });

const stop = (why) => {
  rmSync(release, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
  console.error(`패키징을 멈췄습니다: ${why}`);
  process.exit(1);
};
const run = (args, cwd) => {
  const { status, error } = spawnSync(process.execPath, args, { cwd, stdio: 'inherit' });
  if (status !== 0) stop(error?.message ?? `종료 코드 ${status}`);
};
run([npm, 'run', 'typecheck'], root);
run([npm, 'run', 'build'], root);
const require = createRequire(join(desktop, 'package.json'));
// electron-builder는 루트 node_modules에 설치된 Electron을 찾지 못한다. 개발과 E2E에서 쓰는 것과 같은 버전을 알려 준다.
const electron = JSON.parse(readFileSync(require.resolve('electron/package.json'), 'utf8')).version;
run([require.resolve('electron-builder/cli.js'), '--win', '--x64', '--publish', 'never', `-c.electronVersion=${electron}`], desktop);

// 공개할 파일에 이 PC의 홈 폴더나 저장소 경로가 들어가지 않았는지 확인한다. Electron의 파일은 그대로 쓰므로 앱의 것만 본다.
const resources = join(release, 'win-unpacked/resources');
// 드라이브 문자는 도구에 따라 대문자로도 소문자로도 적힌다.
const paths = [homedir(), root].flatMap((p) => [p[0].toUpperCase() + p.slice(1), p[0].toLowerCase() + p.slice(1)]).flatMap((p) => [p, p.replaceAll('\\', '/'), p.replaceAll('\\', '\\\\')]).flatMap((p) => [Buffer.from(p), Buffer.from(p, 'utf16le')]);
const leaks = readdirSync(resources, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && paths.some((p) => readFileSync(join(f.parentPath, f.name)).includes(p))).map((f) => f.name);
if (leaks.length) stop(`이 PC의 경로가 들어간 파일: ${leaks.join(', ')}`);

for (const kind of ['Setup', 'Portable']) {
  const file = `QA-Pilot-${kind}-${version}.exe`;
  const path = join(release, file);
  console.log(`${file}  ${(statSync(path).size / 1024 / 1024).toFixed(1)} MB  SHA-256 ${createHash('sha256').update(readFileSync(path)).digest('hex')}`);
}
