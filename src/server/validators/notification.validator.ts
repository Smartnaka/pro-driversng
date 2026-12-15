import { parsePositiveIntId } from '../utils/parsers.ts';

export type ParseNotificationIdResult =
  | { ok: true; id: number }
  | { ok: false; status: 400; error: string };

export function parseNotificationIdParam(
  rawId: unknown
): ParseNotificationIdResult {
  const id = parsePositiveIntId(rawId);
  if (id === null) {
    return { ok: false, status: 400, error: 'Invalid notification ID.' };
  }
  return { ok: true, id };
}
