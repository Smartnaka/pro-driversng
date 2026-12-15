import dotenv from 'dotenv';

dotenv.config({ quiet: true });

export const DEFAULT_PORT = 3000;

export function normalizeHttpUrl(rawValue: string | undefined): string | undefined {
  const trimmed = rawValue?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return undefined;
  }
}

export function normalizeOrigin(rawValue: string | undefined): string | undefined {
  const trimmed = rawValue?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return undefined;
  }
}

export function getPaystackPublicKey(
  env: NodeJS.ProcessEnv = process.env
): string {
  return env.PAYSTACK_PUBLIC_KEY || '';
}

export function isGoogleMapsConfigured(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return Boolean(env.VITE_GOOGLE_MAPS_API_KEY);
}

export function getAppUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return normalizeHttpUrl(env.APP_URL) || env.APP_URL?.trim().replace(/\/+$/, '') || undefined;
}

export function getFrontendUrl(
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  return normalizeHttpUrl(env.FRONTEND_URL) || getAppUrl(env);
}

export function getBackendUrl(
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  return (
    normalizeHttpUrl(env.RENDER_EXTERNAL_URL) ||
    normalizeHttpUrl(env.BACKEND_URL) ||
    getAppUrl(env)
  );
}

export function getAllowedCorsOrigins(
  env: NodeJS.ProcessEnv = process.env
): Set<string> {
  const allowed = new Set<string>();
  const add = (candidate: string | undefined) => {
    const origin = normalizeOrigin(candidate);
    if (origin) {
      allowed.add(origin);
    }
  };

  const rawList = env.CORS_ALLOWED_ORIGINS?.trim();
  if (rawList) {
    for (const item of rawList.split(',')) {
      add(item);
    }
  }

  add(env.FRONTEND_URL);
  add(env.APP_URL);
  return allowed;
}
