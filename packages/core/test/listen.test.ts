import { createServer, type Server } from 'node:net';
import { expect, it } from 'vitest';
import { listen } from '../../../fixtures/listen.mjs';

it('테스트 서버는 브라우저가 막는 포트를 받으면 다른 포트를 쓴다', async () => {
  const server = createServer();
  const real = server.address.bind(server);
  let asked = 0;
  // OS가 처음 두 번은 막힌 포트를 준 것처럼 보이게 한다.
  server.address = (() => ([6000, 10080][asked++] ? { address: '127.0.0.1', family: 'IPv4', port: [6000, 10080][asked - 1]! } : real())) as Server['address'];
  const port = await listen(server);
  expect(asked).toBe(3);
  expect(port).toBe((real() as { port: number }).port);
  await new Promise((r) => server.close(r));
});
