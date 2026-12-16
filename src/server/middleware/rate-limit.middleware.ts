import {
  createPostgresRateLimiter,
  createRateLimitMiddleware,
} from '../rate-limit.ts';

export const adminBootstrapRateLimiter = createPostgresRateLimiter({
  keyPrefix: 'account:admin-bootstrap',
});

export const partnerRoleRateLimiter = createPostgresRateLimiter({
  keyPrefix: 'account:partner-role',
});

export const accountActionRateLimiter = createPostgresRateLimiter({
  keyPrefix: 'account:action',
});

export const adminApiRateLimiter = createPostgresRateLimiter({
  keyPrefix: 'admin:api',
});

export const adminIpFloodRateLimit = createRateLimitMiddleware({
  limiter: adminApiRateLimiter,
  scope: 'ip-flood',
  windowMs: 60 * 1000,
  maxHits: 120,
  message: 'Too many admin API requests. Please wait a moment and try again.',
});

export const adminReadRateLimit = createRateLimitMiddleware({
  limiter: adminApiRateLimiter,
  scope: 'read',
  windowMs: 60 * 1000,
  maxHits: 60,
  message: 'Too many admin dashboard requests. Please wait a moment.',
});

export const adminMutationRateLimit = createRateLimitMiddleware({
  limiter: adminApiRateLimiter,
  scope: 'mutation',
  windowMs: 5 * 60 * 1000,
  maxHits: 30,
  message: 'Too many administrative changes in a short period. Please wait before retrying.',
});

export const adminSensitiveRateLimit = createRateLimitMiddleware({
  limiter: adminApiRateLimiter,
  scope: 'sensitive',
  windowMs: 5 * 60 * 1000,
  maxHits: 10,
  message: 'Too many sensitive administrative requests. Please wait before retrying.',
});
