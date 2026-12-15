import dotenv from 'dotenv';

dotenv.config({ quiet: true });

export const DEFAULT_PORT = 3000;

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
  const configured = env.APP_URL?.trim();
  return configured || undefined;
}
