import type { NextFunction, Request, Response } from 'express';
import { parsePositiveIntId } from '../utils/parsers.ts';

export function validatePositiveIntParam(paramName = 'id') {
  return (req: Request, res: Response, next: NextFunction): void => {
    const parsed = parsePositiveIntId(req.params[paramName]);
    if (parsed === null) {
      res.status(400).json({ error: `Invalid ${paramName} parameter.` });
      return;
    }
    next();
  };
}
