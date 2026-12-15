import {
  AUTH_ERROR_CODES,
  AUTH_ERROR_DEFAULT_MESSAGES,
  ApiError,
  parseServerErrorResponse,
} from './auth-errors';

export { ApiError } from './auth-errors';

let tokenGetter: (() => Promise<string | null>) | null = null;
let sessionExpiredHandler: ((err: ApiError) => void) | null = null;

const CREDENTIAL_AUTH_PATHS = [
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/logout',
  '/api/auth/password-reset/request',
  '/api/auth/password-reset/confirm',
  '/api/auth/me/password',
  '/api/auth/me/deactivate',
];

export function normalizeApiBaseUrl(rawUrl?: string | null): string {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function getApiBaseUrl(): string {
  const configured =
    typeof import.meta !== 'undefined' && import.meta.env
      ? import.meta.env.VITE_API_BASE_URL
      : undefined;
  return normalizeApiBaseUrl(configured);
}

export function resolveApiUrl(
  path: string,
  baseUrl: string = getApiBaseUrl()
): string {
  const trimmed = path.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  const normalizedPath = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const cleanBase = normalizeApiBaseUrl(baseUrl);
  return cleanBase ? `${cleanBase}${normalizedPath}` : normalizedPath;
}

export function registerTokenGetter(fn: (() => Promise<string | null>) | null) {
  tokenGetter = fn;
}

export function registerSessionExpiredHandler(
  fn: ((err: ApiError) => void) | null
) {
  sessionExpiredHandler = fn;
}

function isCredentialCheckPath(path: string): boolean {
  let cleanPath = path.split('?')[0];
  if (/^https?:\/\//i.test(cleanPath)) {
    try {
      cleanPath = new URL(cleanPath).pathname;
    } catch {
      // Keep original path
    }
  }
  return CREDENTIAL_AUTH_PATHS.some((p) => cleanPath === p);
}

async function parseResponseBodySafe(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => '');
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function buildApiErrorFromResponse(
  path: string,
  status: number,
  body: unknown
): ApiError {
  const parsed = parseServerErrorResponse(status, body);
  const apiError = new ApiError({
    status,
    code: parsed.code,
    message: parsed.message,
    fieldErrors: parsed.fieldErrors,
    retryAfterSeconds: parsed.retryAfterSeconds,
  });

  const shouldNotifySessionExpired =
    apiError.code === AUTH_ERROR_CODES.SESSION_EXPIRED ||
    (status === 401 && !isCredentialCheckPath(path));

  if (shouldNotifySessionExpired && sessionExpiredHandler) {
    sessionExpiredHandler(apiError);
  }

  return apiError;
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const headers = new Headers(options.headers || {});
  if (!headers.has('Content-Type') && options.body) {
    headers.set('Content-Type', 'application/json');
  }
  if (!headers.has('X-Requested-With')) {
    headers.set('X-Requested-With', 'XMLHttpRequest');
  }

  if (tokenGetter && !headers.has('Authorization')) {
    const token = await tokenGetter();
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
  }

  const targetUrl = resolveApiUrl(path);
  let res: Response;
  try {
    res = await fetch(targetUrl, {
      ...options,
      credentials: options.credentials ?? 'include',
      headers,
    });
  } catch {
    throw new ApiError({
      status: 0,
      code: AUTH_ERROR_CODES.NETWORK_ERROR,
      message: AUTH_ERROR_DEFAULT_MESSAGES.NETWORK_ERROR,
    });
  }

  const body = await parseResponseBodySafe(res);
  if (!res.ok) {
    throw buildApiErrorFromResponse(path, res.status, body);
  }

  if (body === null) {
    throw new ApiError({
      status: res.status,
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: AUTH_ERROR_DEFAULT_MESSAGES.SERVER_ERROR,
    });
  }

  return body as T;
}

export async function apiFetchBlob(
  path: string
): Promise<{ blob: Blob; contentType: string }> {
  const headers = new Headers();
  headers.set('X-Requested-With', 'XMLHttpRequest');
  if (tokenGetter) {
    const token = await tokenGetter();
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
  }

  const targetUrl = resolveApiUrl(path);
  let res: Response;
  try {
    res = await fetch(targetUrl, {
      credentials: 'include',
      headers,
    });
  } catch {
    throw new ApiError({
      status: 0,
      code: AUTH_ERROR_CODES.NETWORK_ERROR,
      message: AUTH_ERROR_DEFAULT_MESSAGES.NETWORK_ERROR,
    });
  }

  if (!res.ok) {
    const body = await parseResponseBodySafe(res);
    throw buildApiErrorFromResponse(path, res.status, body);
  }

  const contentType =
    res.headers.get('content-type') || 'application/octet-stream';
  const blob = await res.blob();
  return { blob, contentType };
}
