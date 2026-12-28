import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';
import type { Plugin } from 'vite';
import { themeCss } from './src/shared/themes';

// file://로 여는 빌드 결과물에만 CSP를 넣는다. 개발 서버는 HMR 인라인 스크립트가 필요하다.
const csp: Plugin = {
  name: 'qa-pilot-csp',
  apply: 'build',
  transformIndexHtml: () => [{
    tag: 'meta',
    attrs: {
      'http-equiv': 'Content-Security-Policy',
      content: "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: qa-shot:; font-src 'self'; base-uri 'none'; form-action 'none'",
    },
    injectTo: 'head-prepend',
  }],
};

// 테마 색은 src/shared/themes.ts 한 곳에서만 정의하고, 첫 페인트 전에 쓰이도록 head에 넣는다.
const themes: Plugin = {
  name: 'qa-pilot-themes',
  transformIndexHtml: () => [{ tag: 'style', children: themeCss(), injectTo: 'head-prepend' }],
};

export default defineConfig({
  main: { build: { rollupOptions: { input: resolve(import.meta.dirname, 'src/main/index.ts') } } },
  preload: {
    build: {
      externalizeDeps: false,
      rollupOptions: { input: resolve(import.meta.dirname, 'src/preload/index.ts'), output: { format: 'cjs', entryFileNames: 'index.cjs' } },
    },
  },
  renderer: { root: 'src/renderer', plugins: [react(), tailwindcss(), themes, csp], build: { rollupOptions: { input: resolve(import.meta.dirname, 'src/renderer/index.html') } } },
});
