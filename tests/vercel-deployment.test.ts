import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import serverlessApp from '../api/index.ts';
import { app, initServerlessApp, isVercelRuntime, startServer } from '../server.ts';

test('1. vercel.json configures Vite build output, SPA fallback, and removes conflicting /api serverless rewrites', () => {
  const vercelPath = path.resolve(process.cwd(), 'vercel.json');
  assert.equal(fs.existsSync(vercelPath), true);

  const config = JSON.parse(fs.readFileSync(vercelPath, 'utf8')) as {
    buildCommand?: string;
    outputDirectory?: string;
    rewrites?: Array<{ source: string; destination: string }>;
  };

  assert.equal(config.buildCommand, 'npm run build');
  assert.equal(config.outputDirectory, 'dist');
  assert.ok(Array.isArray(config.rewrites));

  const apiRootRule = config.rewrites.find((r) => r.source === '/api');
  const apiWildcardRule = config.rewrites.find((r) => r.source === '/api/(.*)');
  const spaFallbackRule = config.rewrites.find((r) => r.destination === '/index.html');

  assert.equal(apiRootRule, undefined);
  assert.equal(apiWildcardRule, undefined);
  assert.equal(
    config.rewrites.some((r) => r.destination.includes('/api/index')),
    false
  );
  assert.ok(spaFallbackRule);

  const vercelIgnore = fs.readFileSync(
    path.resolve(process.cwd(), '.vercelignore'),
    'utf8'
  );
  assert.equal(vercelIgnore.includes('api/'), true);
  assert.equal(vercelIgnore.includes('server.ts'), true);
  assert.equal(vercelIgnore.includes('src/server/'), true);
});

test('2. api/index.ts exports the exact Express app instance from server.ts without creating a second app', () => {
  assert.equal(serverlessApp, app);

  const entrySource = fs.readFileSync(
    path.resolve(process.cwd(), 'api/index.ts'),
    'utf8'
  );
  assert.equal(/express\s*\(/.test(entrySource), false);
  assert.equal(/\.listen\s*\(/.test(entrySource), false);
  assert.equal(/initServerlessApp\s*\(/.test(entrySource), true);
});

test('3. Serverless cold start validates production auth config and fails closed when misconfigured', () => {
  assert.throws(
    () => initServerlessApp({ NODE_ENV: 'production' }),
    /BETTER_AUTH_SECRET must be set to at least 32 characters/
  );
  assert.throws(
    () =>
      initServerlessApp({
        VERCEL_ENV: 'production',
        BETTER_AUTH_SECRET: 'too-short-secret',
      }),
    /BETTER_AUTH_SECRET must be set to at least 32 characters/
  );

  const returnedApp = initServerlessApp({
    NODE_ENV: 'production',
    VERCEL_ENV: 'production',
    BETTER_AUTH_SECRET: 'vercel_prod_session_secret_with_at_least_32_chars',
  });
  assert.equal(returnedApp, app);

  const tsxBin = path.resolve(process.cwd(), 'node_modules/.bin/tsx');

  // Subprocess cold start without BETTER_AUTH_SECRET in Vercel production must fail closed
  assert.throws(
    () =>
      execFileSync(
        tsxBin,
        ['-e', "import('./api/index.ts').then(() => process.exit(0))"],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            VERCEL: '1',
            VERCEL_ENV: 'production',
            NODE_ENV: 'production',
            BETTER_AUTH_SECRET: '',
          },
          stdio: 'pipe',
        }
      ),
    (err: unknown) => {
      const stderr = String((err as { stderr?: Buffer })?.stderr || '');
      return stderr.includes('BETTER_AUTH_SECRET');
    }
  );

  // Subprocess cold start with valid BETTER_AUTH_SECRET succeeds cleanly and exits immediately (no app.listen)
  const stdout = execFileSync(
    tsxBin,
    [
      '-e',
      "import('./api/index.ts').then((m) => { console.log(typeof m.default); process.exit(0); })",
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        VERCEL: '1',
        VERCEL_ENV: 'production',
        NODE_ENV: 'production',
        BETTER_AUTH_SECRET: 'vercel_prod_session_secret_with_at_least_32_chars',
      },
      encoding: 'utf8',
      stdio: 'pipe',
    }
  );
  assert.equal(stdout.trim().split(/\r?\n/).at(-1), 'function');
});

test('4. Vercel runtime blocks app.listen() / startServer() and keeps Vite dev middleware out', async () => {
  assert.equal(isVercelRuntime({ VERCEL: '1' }), true);
  assert.equal(isVercelRuntime({ VERCEL: 'true' }), true);
  assert.equal(isVercelRuntime({}), false);

  const prevVercel = process.env.VERCEL;
  try {
    process.env.VERCEL = '1';
    await assert.rejects(
      () => startServer({ port: 0, host: '127.0.0.1' }),
      /startServer\(\) must not be called in a Vercel serverless runtime/
    );
  } finally {
    if (prevVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = prevVercel;
  }

  const stack = (
    (serverlessApp as unknown as { _router?: { stack?: Array<{ name?: string }> } })
      ._router?.stack ?? []
  ).map((layer) => layer.name || '');
  assert.equal(
    stack.some((name) => /vite/i.test(name)),
    false
  );
});

test('5. Exported serverless app serves existing /api/* routes cleanly', async () => {
  const srv = http.createServer(serverlessApp);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  try {
    const address = srv.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), {
      status: 'ok',
      service: 'prodrivers-api',
    });

    const regAdminRes = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'unprivileged@example.com',
        password: 'StrongPassword!123',
        name: 'Normal User',
        role: 'ADMIN',
      }),
    });
    assert.equal(regAdminRes.status, 403);

    const accountMeRes = await fetch(`${baseUrl}/api/account/me`);
    assert.equal(accountMeRes.status, 401);

    const bookingRes = await fetch(`${baseUrl}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(bookingRes.status, 401);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
