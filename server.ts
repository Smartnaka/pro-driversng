import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { app, initServerlessApp } from './src/server/app.ts';
import {
  isProductionRuntime,
  isRenderRuntime,
  isVercelRuntime,
  resolveListenPort,
  validateProductionAuthConfig,
} from './src/server/config/runtime.ts';
import {
  attachGracefulShutdown,
  type GracefulShutdownOptions,
} from './src/server/utils/shutdown.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let frontendMiddlewareConfigured = false;

export {
  app,
  attachGracefulShutdown,
  initServerlessApp,
  isRenderRuntime,
  isVercelRuntime,
  resolveListenPort,
  type GracefulShutdownOptions,
};
export default app;

export async function startServer(options?: {
  port?: number;
  host?: string;
}): Promise<http.Server> {
  if (isVercelRuntime() && !isRenderRuntime()) {
    throw new Error(
      'startServer() must not be called in a Vercel serverless runtime.'
    );
  }
  validateProductionAuthConfig();
  const httpServer = http.createServer(app);

  if (!frontendMiddlewareConfigured) {
    frontendMiddlewareConfigured = true;
    if (!isProductionRuntime() && !isVercelRuntime()) {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: {
          middlewareMode: true,
          ws: { server: httpServer },
        },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } else {
      const distDir = path.resolve(__dirname, 'dist');
      app.use(express.static(distDir));
      app.get('*', (req, res) => {
        if (req.path === '/api' || req.path.startsWith('/api/')) {
          return res.status(404).json({ error: 'API route not found.' });
        }
        const indexHtml = path.join(distDir, 'index.html');
        if (fs.existsSync(indexHtml)) {
          return res.sendFile(indexHtml);
        }
        return res.status(404).send('Production build not found.');
      });
    }
  }

  const listenPort = resolveListenPort(options?.port);
  const listenHost = options?.host ?? '0.0.0.0';

  attachGracefulShutdown(httpServer);

  await new Promise<void>((resolve) => {
    httpServer.listen(listenPort, listenHost, () => {
      const address = httpServer.address();
      const boundPort =
        typeof address === 'object' && address ? address.port : listenPort;
      console.log(`ProDrivers server listening on http://${listenHost}:${boundPort}`);
      resolve();
    });
  });

  return httpServer;
}

const isDirectExecution = (() => {
  try {
    if (typeof process === 'undefined' || !process.argv[1]) return false;
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  } catch {
    return false;
  }
})();

if (isDirectExecution && !isVercelRuntime()) {
  startServer().catch((err) => {
    console.error('Server startup failed:', err);
    process.exit(1);
  });
}
