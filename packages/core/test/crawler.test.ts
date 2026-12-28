import { describe, expect, it } from 'vitest';
import { crawlSite } from '../src/index.js';
import { site } from './helpers.js';

describe('크롤러', () => {
  it('읽기 전용으로 구조를 압축해 수집한다', async () => {
    site.requests.length = 0;
    const progress: string[] = [];
    const r = await crawlSite({ url: site.url, maxDepth: 2, exclude: ['/admin/**'], onProgress: (p) => progress.push(p.path) });
    const paths = r.map.pages.map((p) => p.p);
    expect(r.title).toBe('월간 가계부 (픽스처)');
    expect(r.favicon).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(paths).toEqual(expect.arrayContaining(['/', '/products', '/product/:id', '/blog', '/login']));
    expect(paths.filter((p) => p.startsWith('/product/'))).toHaveLength(1);
    expect(r.stats.duplicatesSkipped).toBeGreaterThanOrEqual(29);
    const home = r.map.pages.find((p) => p.p === '/')!;
    expect(home.b).toContain('지출 추가');
    expect(home.i).toEqual(expect.arrayContaining(['항목명:text*', '금액:number*', '카테고리:select']));
    expect(r.map.common?.l).toContain('상품→/products');
    expect(r.map.api).toEqual(['GET /api/expenses']);
    expect(r.stats.mapChars).toBeLessThan(2500);
    expect(progress.length).toBeGreaterThan(3);
    // 상태를 바꾸는 요청도, 로그아웃·제외 경로 방문도 없어야 한다
    expect(site.requests.filter((x) => !x.startsWith('GET '))).toEqual([]);
    expect(site.requests.some((x) => /logout|admin/.test(x))).toBe(false);
  });
  it('Depth·페이지 제한과 접속 실패·취소', async () => {
    expect((await crawlSite({ url: site.url, maxDepth: 0 })).map.pages).toHaveLength(1);
    expect((await crawlSite({ url: site.url, maxPages: 2 })).map.pages).toHaveLength(2);
    await expect(crawlSite({ url: 'http://127.0.0.1:1' })).rejects.toThrow(/열지 못했습니다/);
    await expect(crawlSite({ url: site.url, signal: AbortSignal.abort() })).rejects.toThrow(/취소/);
  });
});
