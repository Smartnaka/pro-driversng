import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { getTableColumns } from 'drizzle-orm';
import express from 'express';
import { account, session, users, verification } from '../src/db/schema.ts';
import {
  clearBetterAuthSessionCookies,
  getBetterAuthCookieName,
  requireAuth,
  requireRole,
  resolveRequestAuth,
  type AuthRequest,
} from '../src/server/auth.ts';
import {
  auth,
  getTrustedAuthOrigins,
  resolveBetterAuthBaseUrl,
} from '../src/server/better-auth.ts';

test('1. Drizzle schema defines Better Auth tables with integer serial primary keys and cascade userId FKs', () => {
  const userCols = getTableColumns(users);
  assert.ok(userCols.id);
  assert.equal(userCols.id.dataType, 'number');
  assert.ok(userCols.email);
  assert.ok(userCols.emailVerified);
  assert.ok(userCols.fullName);
  assert.ok(userCols.role);
  assert.ok(userCols.updatedAt);
  assert.equal('uid' in userCols, false);
  assert.equal('passwordHash' in userCols, false);

  const sessionCols = getTableColumns(session);
  assert.equal(sessionCols.id.dataType, 'number');
  assert.equal(sessionCols.userId.dataType, 'number');
  assert.ok(sessionCols.token);
  assert.ok(sessionCols.expiresAt);

  const accountCols = getTableColumns(account);
  assert.equal(accountCols.id.dataType, 'number');
  assert.equal(accountCols.userId.dataType, 'number');
  assert.ok(accountCols.providerId);
  assert.ok(accountCols.accountId);
  assert.ok(accountCols.password);

  const verificationCols = getTableColumns(verification);
  assert.equal(verificationCols.id.dataType, 'number');
  assert.ok(verificationCols.identifier);
  assert.ok(verificationCols.value);
  assert.ok(verificationCols.expiresAt);
});

test('2. Better Auth configures serial IDs, cookie prefix, basePath, trusted origins, and cross-origin cookie attributes', () => {
  assert.equal(auth.options.basePath, '/api/auth');
  assert.equal(auth.options.advanced?.database?.generateId, 'serial');
  assert.equal(auth.options.emailAndPassword?.enabled, true);
  assert.equal(auth.options.emailAndPassword?.revokeSessionsOnPasswordReset, true);
  assert.equal(auth.options.session?.cookieCache?.enabled, false);
  assert.equal(auth.options.advanced?.defaultCookieAttributes?.httpOnly, true);
  assert.equal(auth.options.advanced?.defaultCookieAttributes?.path, '/');

  assert.equal(
    getBetterAuthCookieName({ NODE_ENV: 'production' }),
    '__Secure-better-auth.session_token'
  );
  assert.equal(
    getBetterAuthCookieName({ NODE_ENV: 'development' }),
    'better-auth.session_token'
  );

  const prodOrigins = getTrustedAuthOrigins({
    NODE_ENV: 'production',
    FRONTEND_URL: 'https://pro-driversng.vercel.app',
    BETTER_AUTH_URL: 'https://prodriversng-api.onrender.com',
  });
  assert.ok(prodOrigins.includes('https://pro-driversng.vercel.app'));
  assert.ok(prodOrigins.includes('https://prodriversng-api.onrender.com'));
  assert.equal(prodOrigins.includes('https://evil.example'), false);

  assert.equal(
    resolveBetterAuthBaseUrl({
      NODE_ENV: 'production',
      BETTER_AUTH_URL: 'https://prodriversng-api.onrender.com/',
    }),
    'https://prodriversng-api.onrender.com'
  );
});

test('3. clearBetterAuthSessionCookies clears both standard and __Secure- HttpOnly cookies', async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const app = express();
  app.post('/clear', (req, res) => {
    clearBetterAuthSessionCookies(res, req);
    res.json({ ok: true });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const { port } = server.address() as AddressInfo;
    process.env.NODE_ENV = 'production';
    const res = await fetch(`http://127.0.0.1:${port}/clear`, {
      method: 'POST',
      headers: { 'x-forwarded-proto': 'https' },
    });
    assert.equal(res.status, 200);
    const setCookies = res.headers.getSetCookie();
    assert.ok(
      setCookies.some(
        (c) =>
          c.startsWith('better-auth.session_token=;') &&
          /HttpOnly/i.test(c) &&
          /Secure/i.test(c) &&
          /SameSite=None/i.test(c) &&
          /Expires=/i.test(c)
      )
    );
    assert.ok(
      setCookies.some(
        (c) =>
          c.startsWith('__Secure-better-auth.session_token=;') &&
          /HttpOnly/i.test(c) &&
          /Secure/i.test(c) &&
          /SameSite=None/i.test(c) &&
          /Expires=/i.test(c)
      )
    );
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('4. resolveRequestAuth and requireAuth reject unauthenticated requests without touching DB', async () => {
  const fakeReq = { headers: {} } as unknown as express.Request;
  const authResult = await resolveRequestAuth(fakeReq);
  assert.deepEqual(authResult, { status: 'UNAUTHORIZED' });

  const app = express();
  app.get('/protected', requireAuth, (req: AuthRequest, res) => {
    res.json({ user: req.authUser });
  });
  app.get('/admin-only', requireRole('ADMIN'), (_req, res) => {
    res.json({ ok: true });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    const res1 = await fetch(`${baseUrl}/protected`);
    assert.equal(res1.status, 401);
    const body1 = (await res1.json()) as { success: boolean; error: { code: string } };
    assert.equal(body1.success, false);
    assert.equal(body1.error.code, 'UNAUTHORIZED');

    const res2 = await fetch(`${baseUrl}/admin-only`);
    assert.equal(res2.status, 401);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('5. Server mounts Better Auth before express.json() and frontend never stores tokens in Web Storage', () => {
  const appSrc = fs.readFileSync(path.resolve('src/server/app.ts'), 'utf8');
  const appCode = appSrc.replace(/\/\/.*$/gm, '');
  const handlerIdx = appCode.indexOf("instance.all('/api/auth/*', toNodeHandler(auth))");
  const jsonIdx = appCode.indexOf('express.json(');
  assert.ok(handlerIdx > -1, 'Missing Better Auth toNodeHandler mount in src/server/app.ts');
  assert.ok(jsonIdx > -1, 'Missing express.json() in src/server/app.ts');
  assert.ok(
    handlerIdx < jsonIdx,
    'Better Auth handler must be mounted BEFORE express.json()'
  );

  const authClientSrc = fs.readFileSync(path.resolve('src/lib/auth-client.ts'), 'utf8');
  assert.match(authClientSrc, /createAuthClient/);
  assert.match(authClientSrc, /credentials:\s*'include'/);
  assert.equal(/localStorage|sessionStorage/i.test(authClientSrc), false);

  const authCtxSrc = fs.readFileSync(path.resolve('src/context/AuthContext.tsx'), 'utf8');
  assert.equal(/localStorage|sessionStorage/i.test(authCtxSrc), false);
  assert.equal(/firebase/i.test(authCtxSrc), false);
  assert.match(authCtxSrc, /\/api\/account\/me/);
  assert.match(authCtxSrc, /authClient/);

  const apiSrc = fs.readFileSync(path.resolve('src/lib/api.ts'), 'utf8');
  assert.equal(/localStorage|sessionStorage/i.test(apiSrc), false);
  assert.match(apiSrc, /credentials:.*'include'/);
  assert.match(apiSrc, /X-Requested-With/);
});
