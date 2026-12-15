import {
  isProductionRuntime,
  validateProductionAuthConfig,
} from '../auth.ts';
import { DEFAULT_PORT } from './env.ts';

export { isProductionRuntime, validateProductionAuthConfig };

export function isVercelRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.VERCEL?.trim().toLowerCase();
  return flag === '1' || flag === 'true';
}

export function isRenderRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.RENDER?.trim().toLowerCase();
  return flag === '1' || flag === 'true' || Boolean(env.RENDER_SERVICE_ID?.trim());
}

export function resolveListenPort(
  explicitPort?: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  if (
    typeof explicitPort === 'number' &&
    Number.isInteger(explicitPort) &&
    explicitPort >= 0
  ) {
    return explicitPort;
  }
  const rawPort = env.PORT?.trim();
  if (rawPort) {
    const parsed = Number(rawPort);
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
      return parsed;
    }
  }
  return DEFAULT_PORT;
}
