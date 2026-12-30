import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
export default defineConfig({
  // 빌드하지 않아도 지금 소스로 확인한다.
  resolve: { alias: { '@qa-pilot/core': resolve(import.meta.dirname, '../core/src/index.ts') } },
  test: { include: ['test/**/*.test.ts'] },
});
