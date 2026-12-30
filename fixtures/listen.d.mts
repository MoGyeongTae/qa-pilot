import type { Server } from 'node:net';
export function listen(server: Server, host?: string | null): Promise<number>;
