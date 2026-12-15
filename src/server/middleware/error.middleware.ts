import type { NextFunction, Request, Response } from 'express';
import { AUTH_ERROR_CODES, sendAuthError } from '../auth-errors.ts';

export function malformedJsonErrorMiddleware(
  err: unknown,
  _req: Request,
  res: Response,
  next: NextFunction
): unknown {
  if (
    err instanceof SyntaxError &&
    'status' in err &&
    (err as { status?: number }).status === 400
  ) {
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.VALIDATION_ERROR,
      message: 'Malformed JSON request body.',
      statusCode: 400,
    });
  }
  return next(err);
}
