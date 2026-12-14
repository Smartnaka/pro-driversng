import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { closePool, isTransientIdlePoolError, pool } from '../src/db/index.ts';
import {
  attachGracefulShutdown,
  isRenderRuntime,
  isVercelRuntime,
  resolveListenPort,
  startServer,
} from '../server.ts';

async function getEphemeralPort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '0.0.0.0', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

test('1. package.json configures tsx in dependencies and a production-compatible start script', () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')
  ) as {
    scripts: Record<string, string>;
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };

  assert.equal(pkg.scripts.build, 'vite build');
  assert.equal(pkg.scripts.start, 'NODE_ENV=production tsx server.ts');
  assert.equal(typeof pkg.dependencies.tsx, 'string');
  assert.equal(pkg.devDependencies.tsx, undefined);
});

test('2. resolveListenPort uses process.env.PORT and defaults cleanly', () => {
  assert.equal(resolveListenPort(undefined, { PORT: '10000' }), 10000);
  assert.equal(resolveListenPort(0, { PORT: '10000' }), 0);
  assert.equal(resolveListenPort(undefined, { PORT: '' }), 3000);
  assert.equal(resolveListenPort(undefined, { PORT: 'invalid' }), 3000);
});

test('3. Render runtime detection stays isolated from Vercel serverless mode', () => {
  assert.equal(isRenderRuntime({ RENDER: 'true' }), true);
  assert.equal(isRenderRuntime({ RENDER_SERVICE_ID: 'srv-123' }), true);
  assert.equal(isRenderRuntime({}), false);
  assert.equal(isVercelRuntime({ RENDER: 'true' }), false);
  assert.equal(typeof pool.end, 'function');
  assert.equal(typeof closePool, 'function');
});

test('4. attachGracefulShutdown closes HTTP server and PostgreSQL pool on SIGTERM and SIGINT', async () => {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    const srv = http.createServer((_req, res) => res.end('ok'));
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));

    let poolClosed = 0;
    let exitedWith: number | null = null;

    const controller = attachGracefulShutdown(srv, {
      closePoolFn: async () => {
        poolClosed += 1;
      },
      exitFn: (code) => {
        exitedWith = code;
      },
      timeoutMs: 2000,
    });

    await controller.shutdown(signal);
    controller.detach();

    assert.equal(srv.listening, false);
    assert.equal(poolClosed, 1);
    assert.equal(exitedWith, 0);
  }
});

test('5. startServer binds to 0.0.0.0 on process.env.PORT without Vite in production and serves /api/health', async () => {
  const prevEnv = { ...process.env };
  let srv: http.Server | null = null;
  try {
    const freePort = await getEphemeralPort();
    process.env.NODE_ENV = 'production';
    process.env.RENDER = 'true';
    process.env.PORT = String(freePort);
    process.env.AUTH_SESSION_SECRET = 'render_prod_session_secret_at_least_32_chars';
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;

    srv = await startServer();
    const addr = srv.address() as AddressInfo;
    assert.equal(addr.address, '0.0.0.0');
    assert.equal(addr.port, freePort);

    const healthRes = await fetch(`http://127.0.0.1:${addr.port}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), {
      status: 'ok',
      service: 'prodrivers-api',
    });

    const missingApiRes = await fetch(`http://127.0.0.1:${addr.port}/api/unknown-route`);
    assert.equal(missingApiRes.status, 404);
  } finally {
    if (srv) {
      await new Promise<void>((resolve) => srv!.close(() => resolve()));
    }
    process.env = prevEnv;
  }
});

test('6. Production child process via tsx server.ts listens on PORT, serves /api/health, and exits 0 on SIGTERM', async () => {
  const freePort = await getEphemeralPort();
  const tsxBin = path.resolve(process.cwd(), 'node_modules/.bin/tsx');

  const child = spawn(tsxBin, ['server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      RENDER: 'true',
      PORT: String(freePort),
      AUTH_SESSION_SECRET: 'render_subprocess_session_secret_32_chars_min',
      VERCEL: '',
      VERCEL_ENV: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => {
        reject(new Error(`Server did not start in time. stdout=${stdout} stderr=${stderr}`));
      }, 15000);

      const check = () => {
        if (stdout.includes(`http://0.0.0.0:${freePort}`)) {
          clearTimeout(deadline);
          resolve();
        }
      };

      child.stdout.on('data', check);
      child.once('exit', (code) => {
        clearTimeout(deadline);
        reject(new Error(`Child exited early (${code}). stdout=${stdout} stderr=${stderr}`));
      });
    });

    const healthRes = await fetch(`http://127.0.0.1:${freePort}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), {
      status: 'ok',
      service: 'prodrivers-api',
    });

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        child.once('exit', (code, signal) => resolve({ code, signal }));
      }
    );

    child.kill('SIGTERM');
    const result = await exitPromise;
    assert.equal(result.code, 0);
    assert.equal(result.signal, null);
    assert.ok(stdout.includes('Received SIGTERM. Shutting down HTTP server and PostgreSQL pool...'));
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  }
});

test('7. isTransientIdlePoolError classifies idle socket drops cleanly without masking non-transient errors', () => {
  assert.equal(
    isTransientIdlePoolError(new Error('Connection terminated unexpectedly')),
    true
  );
  assert.equal(
    isTransientIdlePoolError(Object.assign(new Error('reset'), { code: 'ECONNRESET' })),
    true
  );
  assert.equal(
    isTransientIdlePoolError(Object.assign(new Error('admin'), { code: '57P01' })),
    true
  );
  assert.equal(isTransientIdlePoolError(new Error('password authentication failed')), false);
});

