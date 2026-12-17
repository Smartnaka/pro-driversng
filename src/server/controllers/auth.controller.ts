import type { Request, Response } from 'express';
import { APIError } from 'better-auth/api';
import { clearBetterAuthSessionCookies } from '../auth.ts';
import {
  AUTH_ERROR_CODES,
  AuthAppError,
  sendAuthError,
} from '../auth-errors.ts';
import type { AuthRequest } from '../middleware/auth.middleware.ts';
import { isOriginAllowedForCors } from '../middleware/cors.middleware.ts';
import { RateLimitError } from '../rate-limit.ts';
import { authService } from '../services/auth.service.ts';
import { getClientIp } from '../utils/http.ts';
import { parseAdminBootstrapToken } from '../validators/auth.validator.ts';

function getRequestContext(req: Request) {
  return {
    clientIp: getClientIp(req),
    userAgent:
      typeof req.headers['user-agent'] === 'string'
        ? req.headers['user-agent']
        : null,
  };
}

function handleAccountError(res: Response, err: unknown): boolean {
  if (err instanceof RateLimitError) {
    sendAuthError(res, {
      code: err.code,
      message: err.message,
      statusCode: err.statusCode,
      retryAfterSeconds: err.retryAfterSeconds,
    });
    return true;
  }
  if (err instanceof AuthAppError) {
    sendAuthError(res, {
      code: err.code,
      message: err.message,
      statusCode: err.statusCode,
      fieldErrors: err.fieldErrors,
      retryAfterSeconds: err.retryAfterSeconds,
    });
    return true;
  }
  if (err instanceof APIError) {
    sendAuthError(res, {
      code: AUTH_ERROR_CODES.VALIDATION_ERROR,
      message: err.message || 'Unable to complete account request.',
      statusCode: err.statusCode || 400,
    });
    return true;
  }
  return false;
}

export async function getMe(req: AuthRequest, res: Response) {
  try {
    const payload = await authService.getMe(req.authUser!, req.authSession);
    res.json(payload);
  } catch (err: unknown) {
    console.error('Get me error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to load your profile right now.',
      statusCode: 500,
    });
  }
}

export async function updateMe(req: AuthRequest, res: Response) {
  try {
    const payload = await authService.updateMe(req.authUser!, req.body);
    res.json(payload);
  } catch (err: unknown) {
    if (handleAccountError(res, err)) return;

    console.error('Update profile error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to update profile settings.',
      statusCode: 500,
    });
  }
}

export async function completeOnboarding(req: AuthRequest, res: Response) {
  const rawOrigin = Array.isArray(req.headers.origin)
    ? req.headers.origin[0]
    : req.headers.origin;
  if (
    typeof rawOrigin === 'string' &&
    rawOrigin.trim() &&
    !isOriginAllowedForCors(rawOrigin, req.headers)
  ) {
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.FORBIDDEN,
      message: 'Request origin is not allowed.',
      statusCode: 403,
    });
  }

  try {
    const payload = await authService.completeOnboarding(
      req.authUser!,
      getRequestContext(req)
    );
    res.json(payload);
  } catch (err: unknown) {
    if (handleAccountError(res, err)) return;

    console.error('Complete onboarding error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to complete onboarding right now.',
      statusCode: 500,
    });
  }
}

export async function setPartnerRole(req: AuthRequest, res: Response) {
  try {
    const payload = await authService.setPartnerRole(
      {
        authUser: req.authUser!,
        body: req.body,
      },
      getRequestContext(req)
    );
    res.json(payload);
  } catch (err: unknown) {
    if (handleAccountError(res, err)) return;

    console.error('Set partner role error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to update your partner role right now.',
      statusCode: 500,
    });
  }
}

export async function setPassword(req: AuthRequest, res: Response) {
  try {
    const payload = await authService.setPassword(
      {
        authUser: req.authUser!,
        reqHeaders: req.headers,
        body: req.body,
      },
      getRequestContext(req)
    );
    res.json(payload);
  } catch (err: unknown) {
    if (handleAccountError(res, err)) return;

    console.error('Set password error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to set password right now.',
      statusCode: 500,
    });
  }
}

export async function adminBootstrap(req: AuthRequest, res: Response) {
  try {
    const result = await authService.adminBootstrap(
      {
        authUser: req.authUser!,
        providedToken: parseAdminBootstrapToken(req),
      },
      getRequestContext(req)
    );

    res.json({
      user: result.user,
      bootstrapDeactivated: result.bootstrapDeactivated,
    });
  } catch (err: unknown) {
    if (handleAccountError(res, err)) return;

    console.error('Admin bootstrap error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to complete admin provisioning.',
      statusCode: 500,
    });
  }
}

export async function deactivateAccount(req: AuthRequest, res: Response) {
  try {
    const payload = await authService.deactivateAccount({
      authUser: req.authUser!,
      password: req.body?.password,
      clientIp: getClientIp(req),
    });

    clearBetterAuthSessionCookies(res, req);

    res.json(payload);
  } catch (err: unknown) {
    if (handleAccountError(res, err)) return;

    console.error('Deactivate account error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to deactivate account right now.',
      statusCode: 500,
    });
  }
}
