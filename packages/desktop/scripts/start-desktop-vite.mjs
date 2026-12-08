import { fileURLToPath } from 'node:url';

export async function startDesktopVite({ port = 5173, strictPort = true } = {}) {
  process.env.NODE_ENV = 'development';
  const { createServer } = await import('vite');
  const server = await createServer({
    root: fileURLToPath(new URL('../renderer/', import.meta.url)),
    configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
    server: { host: 'localhost', port, strictPort },
  });
  try {
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === 'string') throw new Error('Desktop Vite server did not open a TCP port');
    return { server, port: address.port };
  } catch (error) {
    await server.close().catch(() => {});
    throw error;
  }
}
