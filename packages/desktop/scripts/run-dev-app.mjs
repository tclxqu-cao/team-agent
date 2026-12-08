import './configure-dev-app-name.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const withVite = args[0] === '--with-vite';
let vite;
try {
  if (withVite) {
    args.shift();
    delete process.env.NODE_ENV;
    process.env.VITE_PORT ||= '5173';
    const { createServer } = await import('vite');
    vite = await createServer({
      root: fileURLToPath(new URL('../renderer/', import.meta.url)),
      configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
      server: { port: Number(process.env.VITE_PORT), strictPort: true },
    });
    await vite.listen();
    vite.printUrls();
  }

  const appArgs = [fileURLToPath(new URL('..', import.meta.url)), ...args];
  // LaunchServices makes the app itself responsible for TCC, instead of Node.
  const child = process.platform === 'darwin'
    ? spawn('/usr/bin/open', ['-W', '-n', '-a', fileURLToPath(new URL('../.runtime/agentroam.app', import.meta.url)),
      ...['NODE_ENV', 'VITE_PORT', 'AGENTROAM_DESKTOP_USER_DATA', 'AGENTROAM_DISCOVERY_DIR']
        .flatMap(key => process.env[key] ? ['--env', `${key}=${process.env[key]}`] : []),
      '--args', ...appArgs], { stdio: 'inherit' })
    : spawn(require('electron'), appArgs, { stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
  const [code] = await once(child, 'close');
  process.exitCode = code ?? 1;
} finally {
  await vite?.close();
}
