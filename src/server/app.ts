import express, { type Request } from 'express';
import './config/env.ts';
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
