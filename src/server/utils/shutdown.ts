import type http from 'node:http';
import { closePool } from '../../db/index.ts';

export interface GracefulShutdownOptions {
  closePoolFn?: () => Promise<void>;
  exitFn?: (code: number) => void;
  timeoutMs?: number;
}

export function attachGracefulShutdown(
  httpServer: http.Server,
  options?: GracefulShutdownOptions
): {
  shutdown: (signal: NodeJS.Signals) => Promise<void>;
  detach: () => void;
} {
  const closePoolFn = options?.closePoolFn ?? closePool;
  const exitFn = options?.exitFn ?? ((code: number) => process.exit(code));
  const timeoutMs = options?.timeoutMs ?? 10000;

  let shuttingDown = false;

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`Received ${signal}. Shutting down HTTP server and PostgreSQL pool...`);

    const forceTimer = setTimeout(() => {
      console.error('Graceful shutdown timed out; forcing exit.');
      exitFn(1);
    }, timeoutMs);
    forceTimer.unref();

    let exitCode = 0;
    try {
      await new Promise<void>((resolve, reject) => {
        if (!httpServer.listening) {
          resolve();
          return;
        }
        httpServer.close((err) => {
          if (err) reject(err);
          else resolve();
        });
        if (typeof httpServer.closeIdleConnections === 'function') {
          httpServer.closeIdleConnections();
        }
      });
    } catch (err) {
      exitCode = 1;
      console.error('Error closing HTTP server during shutdown:', err);
    }

    try {
      await closePoolFn();
    } catch (err) {
      exitCode = 1;
      console.error('Error closing PostgreSQL pool during shutdown:', err);
    } finally {
      clearTimeout(forceTimer);
    }

    exitFn(exitCode);
  };

  const onSigTerm = () => {
    void shutdown('SIGTERM');
  };
  const onSigInt = () => {
    void shutdown('SIGINT');
  };

  process.once('SIGTERM', onSigTerm);
  process.once('SIGINT', onSigInt);

  const detach = () => {
    process.off('SIGTERM', onSigTerm);
    process.off('SIGINT', onSigInt);
  };

  httpServer.once('close', detach);

  return { shutdown, detach };
}
