import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import { listen } from '../../../fixtures/listen.mjs';

export interface Seen { method: string; url: string; headers: IncomingHttpHeaders; body: string }
export type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;
/** 받은 요청을 모두 적어 두는 서버. WebSocket 연결 요청은 method가 WS다. */
export async function recorder(handler: Handler) {
  const seen: Seen[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('latin1');
    seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
    handler(req, res, body);
  });
  server.on('upgrade', (req, socket) => { seen.push({ method: 'WS', url: req.url!, headers: req.headers, body: '' }); socket.destroy(); });
  const port = await listen(server);
  return {
    seen, url: `http://127.0.0.1:${port}`, port,
    of: (path: string) => seen.filter((s) => s.url === path),
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}
export type Recorder = Awaited<ReturnType<typeof recorder>>;

export const html = (res: ServerResponse, body: string, headers: Record<string, string | string[]> = {}) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'access-control-allow-origin': '*', ...headers });
  res.end(`<!doctype html><link rel="icon" href="data:,"><title>t</title>${body}`);
};
/** 요청 한 건 어디에든(주소, 헤더, 본문) 값이 들어 있는지 */
export const holds = (s: Seen, ...values: string[]) => values.some((v) => JSON.stringify([s.url, s.headers, s.body]).includes(v));
