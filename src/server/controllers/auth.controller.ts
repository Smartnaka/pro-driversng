import type { Request, Response } from 'express';
import {
  clearSessionCookieOnResponse,
  getSessionCookieFromRequest,
  isProductionRuntime,
  setSessionCookieOnResponse,
  verifyCookieCsrfProtection,
} from '../auth.ts';
import {
  AUTH_ERROR_CODES,
  AuthAppError,
  sendAuthError,
} from '../auth-errors.ts';
import type { AuthRequest } from '../middleware/auth.middleware.ts';
import { ResetValidationError } from '../password-reset.ts';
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

function handleCommonAuthError(res: Response, err: unknown): boolean {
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
  if (err instanceof ResetValidationError) {
    sendAuthError(res, {
      code: err.code,
      message: err.message,
      statusCode: err.statusCode,
      fieldErrors: err.fieldErrors,
    });
    return true;
  }
  return false;
}

export async function register(req: Request, res: Response) {
  try {
    const result = await authService.register(req.body, getRequestContext(req));

    setSessionCookieOnResponse(res, req, result.cookieToken, {
      isProduction: isProductionRuntime(),
    });

    res.status(201).json({ user: result.user });
  } catch (err: unknown) {
    if (handleCommonAuthError(res, err)) return;

    const pgCode =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code || '')
        : '';
    if (pgCode === '23505') {
      return sendAuthError(res, {
        code: AUTH_ERROR_CODES.EMAIL_ALREADY_EXISTS,
        message: 'An account with this email address already exists.',
        statusCode: 409,
        fieldErrors: {
          email:
            'An account with this email already exists. Try signing in instead.',
        },
      });
    }

    console.error('Register error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to complete registration right now. Please try again.',
      statusCode: 500,
    });
  }
}

export async function login(req: Request, res: Response) {
  try {
    const { email, password } = req.body ?? {};
    const result = await authService.login(
      {
        email,
        password,
        existingCookie: getSessionCookieFromRequest(req),
      },
      getRequestContext(req)
    );

    setSessionCookieOnResponse(res, req, result.cookieToken, {
      isProduction: isProductionRuntime(),
    });

    res.json({ user: result.user });
  } catch (err: unknown) {
    if (handleCommonAuthError(res, err)) return;

    console.error('Login error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to sign in right now. Please try again.',
      statusCode: 500,
    });
  }
}

export async function firebaseSync(req: AuthRequest, res: Response) {
  try {
    const result = await authService.firebaseSync(
      {
        authUser: req.authUser!,
        authSession: req.authSession,
        requestedRole: req.body?.role,
      },
      getRequestContext(req)
    );

    if (result.cookieTokenToSet) {
      setSessionCookieOnResponse(res, req, result.cookieTokenToSet, {
        isProduction: isProductionRuntime(),
      });
    }

    res.json({ user: result.user });
  } catch (err: unknown) {
    if (handleCommonAuthError(res, err)) return;

    console.error('Firebase sync error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message:
        'Unable to synchronize your account session. Please try again.',
      statusCode: 500,
    });
  }
}

export async function adminBootstrap(req: AuthRequest, res: Response) {
  try {
    const result = await authService.adminBootstrap(
      {
        authUser: req.authUser!,
        authSession: req.authSession,
        providedToken: parseAdminBootstrapToken(req),
      },
      getRequestContext(req)
    );

    if (result.cookieTokenToSet) {
      setSessionCookieOnResponse(res, req, result.cookieTokenToSet, {
        isProduction: isProductionRuntime(),
      });
    }

    res.json({
      user: result.user,
      bootstrapDeactivated: result.bootstrapDeactivated,
    });
  } catch (err: unknown) {
    if (handleCommonAuthError(res, err)) return;

    console.error('Admin bootstrap error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to complete admin provisioning.',
      statusCode: 500,
    });
  }
}

export async function requestPasswordReset(req: Request, res: Response) {
  try {
    const { email } = req.body ?? {};
    const result = await authService.requestPasswordReset({
      email,
      clientIp: getClientIp(req),
    });
    res.json(result);
  } catch (err: unknown) {
    if (handleCommonAuthError(res, err)) return;

    console.error('Password reset request error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to process reset request right now. Please try again.',
      statusCode: 500,
    });
  }
}

export async function confirmPasswordReset(req: Request, res: Response) {
  try {
    const { email, code, newPassword, confirmPassword } = req.body ?? {};
    const result = await authService.confirmPasswordReset({
      email,
      code,
      newPassword,
      confirmPassword,
      clientIp: getClientIp(req),
    });
    res.json(result);
  } catch (err: unknown) {
    if (handleCommonAuthError(res, err)) return;

    console.error('Password reset confirm error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to reset password right now. Please try again.',
      statusCode: 500,
    });
  }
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

export async function logout(req: Request, res: Response) {
  try {
    const rawCookie = getSessionCookieFromRequest(req);
    const hasBearer = Boolean(req.headers.authorization?.startsWith('Bearer '));
    const csrfValid = verifyCookieCsrfProtection(req);

    const payload = await authService.logout({
      rawCookie,
      hasBearer,
      csrfValid,
    });

    clearSessionCookieOnResponse(res, req, {
      isProduction: isProductionRuntime(),
    });
    res.json(payload);
  } catch (err: unknown) {
    if (err instanceof AuthAppError) {
      return sendAuthError(res, {
        code: err.code,
        message: err.message,
        statusCode: err.statusCode,
        fieldErrors: err.fieldErrors,
        retryAfterSeconds: err.retryAfterSeconds,
      });
    }

    console.error('Logout error:', err);
    clearSessionCookieOnResponse(res, req, {
      isProduction: isProductionRuntime(),
    });
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to complete sign out right now.',
      statusCode: 500,
    });
  }
}

export async function logoutAll(req: AuthRequest, res: Response) {
  try {
    const payload = await authService.logoutAll(req.authUser!.id);
    clearSessionCookieOnResponse(res, req, {
      isProduction: isProductionRuntime(),
    });
    res.json(payload);
  } catch (err: unknown) {
    console.error('Logout all sessions error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to revoke sessions right now.',
      statusCode: 500,
    });
  }
}

export async function rotateSession(req: AuthRequest, res: Response) {
  try {
    const result = await authService.rotateSession(
      {
        authUser: req.authUser!,
        authSession: req.authSession,
      },
      getRequestContext(req)
    );

    setSessionCookieOnResponse(res, req, result.cookieToken, {
      isProduction: isProductionRuntime(),
    });

    res.json({
      user: result.user,
      session: result.session,
    });
  } catch (err: unknown) {
    if (handleCommonAuthError(res, err)) return;

    console.error('Session rotate error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to refresh session right now.',
      statusCode: 500,
    });
  }
}

export async function updateMe(req: AuthRequest, res: Response) {
  try {
    const payload = await authService.updateMe(req.authUser!, req.body);
    res.json(payload);
  } catch (err: unknown) {
    if (handleCommonAuthError(res, err)) return;

    console.error('Update profile error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to update profile settings.',
      statusCode: 500,
    });
  }
}

export async function changePassword(req: AuthRequest, res: Response) {
  try {
    const result = await authService.changePassword(
      {
        authUser: req.authUser!,
        authSession: req.authSession,
        body: req.body,
      },
      getRequestContext(req)
    );

    if (result.cookieTokenToSet) {
      setSessionCookieOnResponse(res, req, result.cookieTokenToSet, {
        isProduction: isProductionRuntime(),
      });
    }

    res.json({ message: result.message });
  } catch (err: unknown) {
    if (handleCommonAuthError(res, err)) return;

    console.error('Change password error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to update password right now.',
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

    clearSessionCookieOnResponse(res, req, {
      isProduction: isProductionRuntime(),
    });

    res.json(payload);
  } catch (err: unknown) {
    if (handleCommonAuthError(res, err)) return;

    console.error('Deactivate account error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to deactivate account right now.',
      statusCode: 500,
    });
  }
}
