// 앱 아이콘을 만든다: packages/desktop/build/icon.ico(Windows), icon.png(그 밖의 OS).
// 그림은 아래 SVG가 전부다. 고친 뒤 `npm run icon`을 실행하고 결과 파일을 커밋한다. PC에 설치된 Chrome이나 Edge로 그린다.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchBrowser } from '../packages/core/dist/index.js';

const out = join(import.meta.dirname, '../packages/desktop/build');
/** Q의 고리 안에서 시작한 체크 표시가 고리를 뚫고 나간다. 작은 크기에서는 선을 굵게 하고 여백을 줄인다. */
const svg = (size) => {
  const small = size <= 32;
  const [r, ring, check, pad] = size <= 16 ? [68, 32, 34, 0] : small ? [70, 27, 30, 4] : [70, 22, 26, 10];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 256 256" style="display:block">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#3b82f6"/><stop offset="1" stop-color="#1d4ed8"/></linearGradient>
    <mask id="m"><rect width="256" height="256" fill="#fff"/><path d="M92 126l32 34 84-90" fill="none" stroke="#000" stroke-width="${check + 26}" stroke-linecap="round" stroke-linejoin="round"/></mask></defs>
    <rect x="${pad}" y="${pad}" width="${256 - pad * 2}" height="${256 - pad * 2}" rx="${small ? 48 : 54}" fill="url(#g)"/>
    <circle cx="122" cy="132" r="${r}" fill="none" stroke="#fff" stroke-width="${ring}" mask="url(#m)"/>
    <path d="M92 126l32 34 84-90" fill="none" stroke="#a7f3d0" stroke-width="${check}" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>`;
};

const browser = await launchBrowser({ headless: true });
const render = async (size) => {
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  await page.setContent(`<body style="margin:0">${svg(size)}</body>`);
  const png = await page.screenshot({ omitBackground: true });
  await page.close();
  return png;
};
try {
  const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
  const images = [];
  for (const size of sizes) images.push(await render(size));
  // ICO = 헤더 6바이트 + 항목마다 16바이트 + PNG들. 256은 0으로 적는다.
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(sizes.length, 4);
  let offset = head.length;
  images.forEach((png, i) => {
    const at = 6 + 16 * i;
    head[at] = head[at + 1] = sizes[i] % 256;
    head.writeUInt16LE(1, at + 4);
    head.writeUInt16LE(32, at + 6);
    head.writeUInt32LE(png.length, at + 8);
    head.writeUInt32LE(offset, at + 12);
    offset += png.length;
  });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'icon.ico'), Buffer.concat([head, ...images]));
  writeFileSync(join(out, 'icon.png'), await render(512));
  console.log(`icon.ico (${sizes.join(', ')}), icon.png (512)`);
} finally {
  await browser.close();
}
