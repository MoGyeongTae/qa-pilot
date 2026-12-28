export function startFixture(port?: number): Promise<{ url: string; port: number; requests: string[]; close(): Promise<void> }>;
