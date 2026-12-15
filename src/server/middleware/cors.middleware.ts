import type { NextFunction, Request, Response } from 'express';
import { isProductionRuntime } from '../auth.ts';
import { getAllowedCorsOrigins, normalizeOrigin } from '../config/env.ts';

function extractHost(headerValue: string | string[] | undefined): string | null {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw || typeof raw !== 'string') return null;
  const first = raw.split(',')[0].trim().toLowerCase();
  return first || null;
}

function isLocalDevelopmentOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return (
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '::1' ||
      parsed.hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

export function isOriginAllowedForCors(
  originHeader: string,
  reqHeaders: Record<string, string | string[] | undefined>,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const normalized = normalizeOrigin(originHeader);
  if (!normalized) {
    return false;
  }

  const requestHost =
    extractHost(reqHeaders['x-forwarded-host']) || extractHost(reqHeaders.host);
  if (requestHost) {
    try {
      if (new URL(normalized).host.toLowerCase() === requestHost) {
        return true;
      }
    } catch {
      return false;
    }
  }

  const configuredOrigins = getAllowedCorsOrigins(env);
  if (configuredOrigins.has(normalized)) {
    return true;
  }

  if (!isProductionRuntime(env) && isLocalDevelopmentOrigin(normalized)) {
    return true;
  }

  return false;
}

export function createCorsMiddleware(env: NodeJS.ProcessEnv = process.env) {
  return (req: Request, res: Response, next: NextFunction) => {
    const rawOrigin = Array.isArray(req.headers.origin)
      ? req.headers.origin[0]
      : req.headers.origin;

    if (!rawOrigin || typeof rawOrigin !== 'string' || !rawOrigin.trim()) {
      return next();
    }

    res.setHeader('Vary', 'Origin');

    const allowed = isOriginAllowedForCors(rawOrigin, req.headers, env);
    if (!allowed) {
      if (req.method.toUpperCase() === 'OPTIONS') {
        return res.status(403).json({ error: 'CORS origin not allowed.' });
      }
      return next();
    }

    const canonicalOrigin = new URL(rawOrigin.trim()).origin;
    res.setHeader('Access-Control-Allow-Origin', canonicalOrigin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader(
      'Access-Control-Allow-Methods',
      'GET, POST, PATCH, PUT, DELETE, OPTIONS'
    );
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-Requested-With'
    );
    res.setHeader('Access-Control-Max-Age', '86400');

    if (req.method.toUpperCase() === 'OPTIONS') {
      return res.status(204).end();
    }

    return next();
  };
}
