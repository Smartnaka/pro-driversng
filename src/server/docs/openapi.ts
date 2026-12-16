import type { Express } from 'express';
import { getBetterAuthCookieName } from '../auth.ts';
import { getBackendUrl } from '../config/env.ts';
import {
  OPENAPI_COMPONENTS_SCHEMAS,
  ROUTE_CATALOG,
  type HttpMethod,
  type OpenApiOperationMetadata,
  type OpenApiParameter,
} from './route-catalog.ts';

export interface DiscoveredRoute {
  method: HttpMethod;
  expressPath: string;
  openApiPath: string;
}

export interface OpenApiDocument {
  openapi: '3.0.3';
  info: {
    title: string;
    version: string;
    description: string;
  };
  servers: Array<{ url: string; description: string }>;
  tags: Array<{ name: string; description: string }>;
  paths: Record<string, Record<string, unknown>>;
  components: {
    securitySchemes: Record<string, unknown>;
    schemas: Record<string, unknown>;
  };
}

interface ExpressLayerLike {
  route?: {
    path?: string | string[];
    methods?: Record<string, boolean>;
  };
  name?: string;
  regexp?: RegExp & { fast_slash?: boolean };
  handle?: {
    stack?: ExpressLayerLike[];
  };
}

const SUPPORTED_METHODS = new Set<HttpMethod>([
  'get',
  'post',
  'patch',
  'put',
  'delete',
]);

const EXCLUDED_DOC_PATHS = new Set([
  '/api/docs',
  '/api/docs.json',
  '/api/openapi.json',
]);

export function expressPathToOpenApi(expressPath: string): string {
  return expressPath.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

function normalizeMountPrefix(prefix: string, layer: ExpressLayerLike): string {
  if (!layer.regexp || layer.regexp.fast_slash) {
    return prefix;
  }
  const source = layer.regexp.source
    .replace('^\\/', '/')
    .replace('\\/?(?=\\/|$)', '')
    .replace(/\\\//g, '/')
    .replace(/\$$/, '');
  if (!source || source === '/') {
    return prefix;
  }
  const cleaned = source.startsWith('/') ? source : `/${source}`;
  return `${prefix}${cleaned}`.replace(/\/+/g, '/');
}

function joinPaths(prefix: string, routePath: string): string {
  if (!prefix || prefix === '/') {
    return routePath.startsWith('/') ? routePath : `/${routePath}`;
  }
  if (!routePath || routePath === '/') {
    return prefix;
  }
  return `${prefix.replace(/\/$/, '')}/${routePath.replace(/^\//, '')}`;
}

function walkExpressStack(
  stack: ExpressLayerLike[],
  prefix: string,
  results: DiscoveredRoute[]
): void {
  for (const layer of stack) {
    if (layer.route && layer.route.path) {
      const routePaths = Array.isArray(layer.route.path)
        ? layer.route.path
        : [layer.route.path];
      const methods = layer.route.methods || {};

      for (const rawPath of routePaths) {
        if (typeof rawPath !== 'string' || rawPath === '*') continue;
        const fullExpressPath = joinPaths(prefix, rawPath);
        if (!fullExpressPath.startsWith('/api')) continue;
        if (EXCLUDED_DOC_PATHS.has(fullExpressPath)) continue;

        for (const [methodKey, enabled] of Object.entries(methods)) {
          const lower = methodKey.toLowerCase() as HttpMethod;
          if (!enabled || !SUPPORTED_METHODS.has(lower)) continue;
          results.push({
            method: lower,
            expressPath: fullExpressPath,
            openApiPath: expressPathToOpenApi(fullExpressPath),
          });
        }
      }
      continue;
    }

    if (layer.handle?.stack && Array.isArray(layer.handle.stack)) {
      const nextPrefix = normalizeMountPrefix(prefix, layer);
      walkExpressStack(layer.handle.stack, nextPrefix, results);
    }
  }
}

export function collectExpressRoutes(app: Express): DiscoveredRoute[] {
  const router = (app as unknown as { _router?: { stack?: ExpressLayerLike[] } })
    ._router;
  if (!router?.stack || !Array.isArray(router.stack)) {
    return [];
  }

  const discovered: DiscoveredRoute[] = [];
  walkExpressStack(router.stack, '', discovered);

  // Deduplicate by method + openApiPath and sort deterministically
  const seen = new Set<string>();
  const unique: DiscoveredRoute[] = [];
  for (const entry of discovered) {
    const key = `${entry.method.toUpperCase()} ${entry.openApiPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(entry);
  }

  return unique.sort((a, b) => {
    if (a.openApiPath === b.openApiPath) {
      return a.method.localeCompare(b.method);
    }
    return a.openApiPath.localeCompare(b.openApiPath);
  });
}

function inferTagFromPath(openApiPath: string): string {
  if (openApiPath.startsWith('/api/account')) return 'Account';
  if (openApiPath.startsWith('/api/auth')) return 'Authentication';
  if (openApiPath.startsWith('/api/notifications')) return 'Notifications';
  if (openApiPath.startsWith('/api/drivers')) return 'Drivers';
  if (openApiPath.startsWith('/api/cars')) return 'Vehicles';
  if (openApiPath.startsWith('/api/reviews') || openApiPath.endsWith('/review')) {
    return 'Reviews';
  }
  if (openApiPath.startsWith('/api/pricing') || openApiPath.startsWith('/api/bookings')) {
    return 'Pricing & Bookings';
  }
  if (openApiPath.startsWith('/api/payments')) return 'Payments';
  if (
    openApiPath.startsWith('/api/driver') ||
    openApiPath.startsWith('/api/driver-documents')
  ) {
    return 'Driver Portal';
  }
  if (openApiPath.startsWith('/api/owner/vehicles')) return 'Vehicles';
  if (openApiPath.startsWith('/api/owner')) return 'Owner Portal';
  if (openApiPath.startsWith('/api/admin')) return 'Admin';
  return 'System';
}

function inferPathParameters(openApiPath: string): OpenApiParameter[] {
  const matches = [...openApiPath.matchAll(/\{([A-Za-z0-9_]+)\}/g)];
  return matches.map((match) => ({
    name: match[1],
    in: 'path',
    required: true,
    schema: { type: 'string' },
  }));
}

function buildFallbackOperation(route: DiscoveredRoute): OpenApiOperationMetadata {
  const pathParams = inferPathParameters(route.openApiPath);
  return {
    tags: [inferTagFromPath(route.openApiPath)],
    summary: `${route.method.toUpperCase()} ${route.openApiPath}`,
    ...(pathParams.length > 0 ? { parameters: pathParams } : {}),
    responses: {
      '200': { description: 'Successful response' },
      '400': {
        description: 'Bad request',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/ErrorResponse' },
          },
        },
      },
      '500': { description: 'Internal server error' },
    },
  };
}

export function generateOpenApiSpec(
  app: Express,
  options?: { serverUrl?: string }
): OpenApiDocument {
  const discoveredRoutes = collectExpressRoutes(app);
  const paths: Record<string, Record<string, unknown>> = {};

  for (const route of discoveredRoutes) {
    const key = `${route.method.toUpperCase()} ${route.openApiPath}`;
    const catalogEntry = ROUTE_CATALOG[key];
    const operation = catalogEntry
      ? {
          ...catalogEntry,
          responses: catalogEntry.responses ?? {
            '200': { description: 'Success' },
          },
        }
      : buildFallbackOperation(route);

    if (!paths[route.openApiPath]) {
      paths[route.openApiPath] = {};
    }
    paths[route.openApiPath][route.method] = operation;
  }

  const configuredServerUrl = options?.serverUrl || getBackendUrl();
  const servers = configuredServerUrl
    ? [
        { url: '/', description: 'Current host (relative)' },
        { url: configuredServerUrl, description: 'Configured backend API server' },
      ]
    : [{ url: '/', description: 'Current API host' }];

  return {
    openapi: '3.0.3',
    info: {
      title: 'ProDriversNG API',
      version: '1.0.0',
      description:
        'OpenAPI 3.0 specification generated from the ProDriversNG Express routes. Authentication endpoints are served by Better Auth under /api/auth/*.',
    },
    servers,
    tags: [
      { name: 'System', description: 'Health checks and runtime config' },
      { name: 'Account', description: 'Authenticated profile, partner onboarding, and admin provisioning' },
      { name: 'Notifications', description: 'In-app user notifications' },
      { name: 'Drivers', description: 'Public vetted driver search and profiles' },
      { name: 'Vehicles', description: 'Public fleet catalog and owner vehicle management' },
      { name: 'Reviews', description: 'Verified customer trip reviews' },
      { name: 'Pricing & Bookings', description: 'NGN quote calculation, booking creation, cancellation, and disputes' },
      { name: 'Payments', description: 'Paystack checkout initialization, verification, and webhooks' },
      { name: 'Driver Portal', description: 'Driver profile, KYC documents, availability, and trip actions' },
      { name: 'Owner Portal', description: 'Fleet owner profile, maintenance blocks, and booking decisions' },
      { name: 'Admin', description: 'Platform verification, approvals, refunds, and governance' },
    ],
    paths,
    components: {
      securitySchemes: {
        cookieAuth: {
          type: 'apiKey',
          in: 'cookie',
          name: getBetterAuthCookieName(),
          description: 'HTTP-only Better Auth session cookie (better-auth.session_token or __Secure-better-auth.session_token in production).',
        },
        paystackSignature: {
          type: 'apiKey',
          in: 'header',
          name: 'x-paystack-signature',
          description: 'HMAC-SHA512 signature computed over the raw webhook payload.',
        },
      },
      schemas: OPENAPI_COMPONENTS_SCHEMAS,
    },
  };
}
