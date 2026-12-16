import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import express, { type Request } from 'express';
import { normalizeApiBaseUrl, resolveApiUrl } from '../src/lib/api.ts';
import {
  getTrustedAuthOrigins,
  resolveBetterAuthBaseUrl,
} from '../src/server/better-auth.ts';
import {
  getAllowedCorsOrigins,
  getBackendUrl,
  getFrontendUrl,
} from '../src/server/config/env.ts';
import {
  createCorsMiddleware,
  isOriginAllowedForCors,
} from '../src/server/middleware/cors.middleware.ts';
import { parseInitializePaymentRequest } from '../src/server/validators/payment.validator.ts';

test('1. Frontend API URL resolver honors VITE_API_BASE_URL and preserves local relative paths', () => {
  assert.equal(normalizeApiBaseUrl(undefined), '');
  assert.equal(normalizeApiBaseUrl(''), '');
  assert.equal(normalizeApiBaseUrl('javascript:alert(1)'), '');
  assert.equal(
    normalizeApiBaseUrl('https://prodriversng-api.onrender.com/'),
    'https://prodriversng-api.onrender.com'
  );

  assert.equal(resolveApiUrl('/api/health', ''), '/api/health');
  assert.equal(resolveApiUrl('api/drivers', ''), '/api/drivers');
  assert.equal(
    resolveApiUrl('/api/account/me', 'https://prodriversng-api.onrender.com/'),
    'https://prodriversng-api.onrender.com/api/account/me'
  );
  assert.equal(
    resolveApiUrl(
      'https://custom.example.com/api/ping',
      'https://prodriversng-api.onrender.com'
    ),
    'https://custom.example.com/api/ping'
  );
});

test('2. Production CORS middleware allows Vercel domain with credentials and blocks unauthorized origins', async () => {
  const prodEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    FRONTEND_URL: 'https://pro-driversng.vercel.app/',
    CORS_ALLOWED_ORIGINS: 'https://app.prodrivers.ng',
  };

  const origins = getAllowedCorsOrigins(prodEnv);
  assert.equal(origins.has('https://pro-driversng.vercel.app'), true);
  assert.equal(origins.has('https://app.prodrivers.ng'), true);

  assert.equal(
    isOriginAllowedForCors(
      'https://pro-driversng.vercel.app',
      { host: 'prodriversng-api.onrender.com' },
      prodEnv
    ),
    true
  );
  assert.equal(
    isOriginAllowedForCors(
      'https://untrusted.example.com',
      { host: 'prodriversng-api.onrender.com' },
      prodEnv
    ),
    false
  );

  const testApp = express();
  testApp.use(createCorsMiddleware(prodEnv));
  testApp.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', service: 'prodrivers-api' });
  });

  const srv = http.createServer(testApp);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  try {
    const addr = srv.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const allowedPreflight = await fetch(`${baseUrl}/api/health`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://pro-driversng.vercel.app',
        'Access-Control-Request-Method': 'POST',
      },
    });
    assert.equal(allowedPreflight.status, 204);
    assert.equal(
      allowedPreflight.headers.get('access-control-allow-origin'),
      'https://pro-driversng.vercel.app'
    );
    assert.equal(
      allowedPreflight.headers.get('access-control-allow-credentials'),
      'true'
    );

    const blockedPreflight = await fetch(`${baseUrl}/api/health`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil-domain.example',
        'Access-Control-Request-Method': 'POST',
      },
    });
    assert.equal(blockedPreflight.status, 403);
    assert.equal(
      blockedPreflight.headers.get('access-control-allow-origin'),
      null
    );

    const webhookNoOrigin = await fetch(`${baseUrl}/api/health`);
    assert.equal(webhookNoOrigin.status, 200);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test('3. Better Auth trusted origins accept Vercel frontend and Render backend and reject untrusted origins', () => {
  const splitEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    FRONTEND_URL: 'https://pro-driversng.vercel.app',
    BETTER_AUTH_URL: 'https://prodriversng-api.onrender.com',
  };

  const trusted = new Set(getTrustedAuthOrigins(splitEnv));
  assert.equal(trusted.has('https://pro-driversng.vercel.app'), true);
  assert.equal(trusted.has('https://prodriversng-api.onrender.com'), true);
  assert.equal(trusted.has('https://evil.attacker'), false);
  assert.equal(
    resolveBetterAuthBaseUrl(splitEnv),
    'https://prodriversng-api.onrender.com'
  );
});

test('4. Frontend and backend URL helpers route Paystack callback to Vercel frontend and OpenAPI to Render backend', () => {
  const prevFrontend = process.env.FRONTEND_URL;
  const prevApp = process.env.APP_URL;
  try {
    process.env.FRONTEND_URL = 'https://pro-driversng.vercel.app/';
    process.env.APP_URL = 'https://prodriversng-api.onrender.com/';

    assert.equal(getFrontendUrl(), 'https://pro-driversng.vercel.app');
    assert.equal(getBackendUrl(), 'https://prodriversng-api.onrender.com');

    const fakeReq = {
      body: { bookingId: 42 },
      headers: { host: 'prodriversng-api.onrender.com' },
      protocol: 'https',
      get: (header: string) =>
        header === 'host' ? 'prodriversng-api.onrender.com' : '',
    } as unknown as Request;

    const parsed = parseInitializePaymentRequest(fakeReq);
    assert.equal(parsed.bookingId, 42);
    assert.equal(parsed.appUrl, 'https://pro-driversng.vercel.app');
  } finally {
    if (prevFrontend === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = prevFrontend;

    if (prevApp === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = prevApp;
  }
});

test('5. render.yaml defines persistent Express web service, Neon DATABASE_URL, Better Auth config, and /api/health', () => {
  const renderYamlPath = path.resolve(process.cwd(), 'render.yaml');
  assert.equal(fs.existsSync(renderYamlPath), true);

  const yaml = fs.readFileSync(renderYamlPath, 'utf8');
  assert.match(yaml, /name:\s*prodriversng-api/);
  assert.match(yaml, /type:\s*web/);
  assert.match(yaml, /runtime:\s*node/);
  assert.match(yaml, /startCommand:\s*npm start/);
  assert.match(yaml, /healthCheckPath:\s*\/api\/health/);
  assert.match(yaml, /key:\s*DATABASE_URL/);
  assert.match(yaml, /key:\s*BETTER_AUTH_SECRET/);
  assert.match(yaml, /key:\s*BETTER_AUTH_URL/);
  assert.match(yaml, /key:\s*GOOGLE_CLIENT_ID/);
  assert.match(yaml, /key:\s*GOOGLE_CLIENT_SECRET/);
  assert.match(yaml, /key:\s*FRONTEND_URL/);
  assert.match(yaml, /key:\s*CORS_ALLOWED_ORIGINS/);
  assert.match(yaml, /https:\/\/pro-driversng\.vercel\.app/);
  assert.match(yaml, /key:\s*PAYSTACK_SECRET_KEY/);

  assert.doesNotMatch(yaml, /drizzle-kit\s+push|drizzle-kit\s+migrate|--force/i);
  assert.doesNotMatch(yaml, /sk_live_|sk_test_|pk_live_|postgres:\/\//i);
});
