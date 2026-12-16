import { randomUUID } from 'node:crypto';
import express, { type Request } from 'express';
import { toNodeHandler } from 'better-auth/node';
import './config/env.ts';
import { auth } from './better-auth.ts';
import {
  isProductionRuntime,
  isVercelRuntime,
  validateProductionAuthConfig,
} from './config/runtime.ts';
import { createCorsMiddleware } from './middleware/cors.middleware.ts';
import { malformedJsonErrorMiddleware } from './middleware/error.middleware.ts';
import { registerApiRoutes } from './routes/index.ts';

export function createApp(): express.Express {
  const instance = express();
  instance.set('trust proxy', 1);
  instance.use(createCorsMiddleware());

  // Add safe diagnostics for email registration without logging credentials or PII.
  instance.use('/api/auth', (req, res, next) => {
    if (req.method !== 'POST' || req.path !== '/sign-up/email') {
      return next();
    }

    const requestId = randomUUID();
    const startedAt = Date.now();
    res.setHeader('X-Request-Id', requestId);
    console.info(
      JSON.stringify({
        event: 'auth.registration.request_started',
        requestId,
        method: req.method,
        path: '/api/auth/sign-up/email',
        timestamp: new Date().toISOString(),
      })
    );

    res.on('finish', () => {
      console.info(
        JSON.stringify({
          event: 'auth.registration.request_finished',
          requestId,
          statusCode: res.statusCode,
          durationMs: Date.now() - startedAt,
          timestamp: new Date().toISOString(),
        })
      );
    });

    next();
  });

  // Mount Better Auth handler BEFORE express.json() so request streams are preserved
  instance.all('/api/auth/*', toNodeHandler(auth));

  // Capture rawBody for Paystack HMAC-SHA512 webhook signature verification
  instance.use(
    express.json({
      limit: '2mb',
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );

  instance.use(malformedJsonErrorMiddleware);
  registerApiRoutes(instance);

  return instance;
}

export const app = createApp();

export function initServerlessApp(
  env: NodeJS.ProcessEnv = process.env
): express.Express {
  validateProductionAuthConfig(env);
  return app;
}

if (isProductionRuntime() || isVercelRuntime()) {
  validateProductionAuthConfig();
}

export default app;
