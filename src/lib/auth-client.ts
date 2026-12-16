import { inferAdditionalFields } from 'better-auth/client/plugins';
import { createAuthClient } from 'better-auth/react';
import type { BetterAuthInstance } from '../server/better-auth';
import { getApiBaseUrl } from './api';

export function resolveAuthClientBaseUrl(): string | undefined {
  const apiBase = getApiBaseUrl();
  return apiBase || undefined;
}

export const authClient = createAuthClient({
  baseURL: resolveAuthClientBaseUrl(),
  basePath: '/api/auth',
  fetchOptions: {
    credentials: 'include',
  },
  plugins: [inferAdditionalFields<BetterAuthInstance>()],
});
