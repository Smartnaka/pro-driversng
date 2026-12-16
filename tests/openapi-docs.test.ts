import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { getBetterAuthCookieName } from '../src/server/auth.ts';
import { app } from '../src/server/app.ts';
import {
  collectExpressRoutes,
  expressPathToOpenApi,
  generateOpenApiSpec,
} from '../src/server/docs/openapi.ts';
import { registerDocsRoutes } from '../src/server/routes/docs.routes.ts';

test('1. collectExpressRoutes discovers all Express /api/* routes automatically', () => {
  const discovered = collectExpressRoutes(app);
  assert.ok(discovered.length >= 45);

  const keys = new Set(
    discovered.map((r) => `${r.method.toUpperCase()} ${r.openApiPath}`)
  );

  // Sample coverage across every domain
  const expected = [
    'GET /api/health',
    'GET /api/config',
    'GET /api/account/me',
    'PATCH /api/account/me',
    'POST /api/account/partner-role',
    'POST /api/account/set-password',
    'POST /api/account/deactivate',
    'POST /api/account/admin-bootstrap',
    'GET /api/notifications',
    'GET /api/drivers',
    'GET /api/drivers/{id}',
    'GET /api/cars',
    'GET /api/cars/{id}',
    'GET /api/reviews/public',
    'POST /api/pricing/quote',
    'POST /api/bookings',
    'POST /api/bookings/{id}/review',
    'POST /api/payments/initialize',
    'POST /api/payments/webhook/paystack',
    'GET /api/driver/me',
    'GET /api/owner/me',
    'POST /api/owner/vehicles',
    'DELETE /api/owner/vehicles/{id}/images/{imageId}',
    'GET /api/admin/overview',
    'PATCH /api/admin/settings/commission',
  ];

  for (const key of expected) {
    assert.ok(keys.has(key), `Missing discovered route: ${key}`);
  }

  assert.equal(expressPathToOpenApi('/api/owner/vehicles/:id/images/:imageId'), '/api/owner/vehicles/{id}/images/{imageId}');
});

test('2. generateOpenApiSpec produces a valid OpenAPI 3.0.3 spec covering every discovered route', () => {
  const discovered = collectExpressRoutes(app);
  const spec = generateOpenApiSpec(app);

  assert.equal(spec.openapi, '3.0.3');
  assert.equal(spec.info.title, 'ProDriversNG API');
  assert.ok(spec.tags.length >= 10);

  const cookieScheme = spec.components.securitySchemes.cookieAuth as {
    type: string;
    in: string;
    name: string;
  };
  assert.equal(cookieScheme.type, 'apiKey');
  assert.equal(cookieScheme.in, 'cookie');
  assert.equal(cookieScheme.name, getBetterAuthCookieName());
  assert.ok(spec.components.securitySchemes.paystackSignature);

  for (const route of discovered) {
    const pathEntry = spec.paths[route.openApiPath];
    assert.ok(pathEntry, `Path missing in spec.paths: ${route.openApiPath}`);
    const op = pathEntry[route.method] as {
      tags?: string[];
      summary?: string;
      responses?: Record<string, unknown>;
    };
    assert.ok(op, `Method missing in spec: ${route.method} ${route.openApiPath}`);
    assert.ok(Array.isArray(op.tags) && op.tags.length > 0);
    assert.ok(typeof op.summary === 'string' && op.summary.length > 0);
    assert.ok(op.responses && Object.keys(op.responses).length > 0);
  }
});

test('3. Newly added modular router endpoints are automatically documented without manual catalog edits', async () => {
  const customApp = express();
  const dynamicRouter = express.Router();
  dynamicRouter.get('/items/:itemId', (_req, res) => {
    res.json({ ok: true });
  });
  customApp.use('/api/custom', dynamicRouter);
  registerDocsRoutes(customApp);

  const srv = http.createServer(customApp);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  try {
    const addr = srv.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/openapi.json`);
    assert.equal(res.status, 200);
    const spec = (await res.json()) as {
      paths: Record<string, Record<string, { parameters?: Array<{ name: string }> }>>;
    };
    const op = spec.paths['/api/custom/items/{itemId}']?.get;
    assert.ok(op);
    assert.equal(op.parameters?.[0]?.name, 'itemId');
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test('4. Live Express app serves /api/openapi.json, /api/docs.json, and Swagger UI at /api/docs/', async () => {
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  try {
    const addr = srv.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const openApiRes = await fetch(`${baseUrl}/api/openapi.json`);
    assert.equal(openApiRes.status, 200);
    const openApiJson = (await openApiRes.json()) as { openapi: string; paths: Record<string, unknown> };
    assert.equal(openApiJson.openapi, '3.0.3');
    assert.ok(openApiJson.paths['/api/health']);

    const aliasRes = await fetch(`${baseUrl}/api/docs.json`);
    assert.equal(aliasRes.status, 200);

    const docsRes = await fetch(`${baseUrl}/api/docs/`);
    assert.equal(docsRes.status, 200);
    const html = await docsRes.text();
    assert.ok(html.includes('ProDriversNG API Documentation'));
    assert.ok(html.includes('swagger-ui'));
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
