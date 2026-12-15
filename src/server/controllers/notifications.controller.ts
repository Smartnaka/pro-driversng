import type { Response } from 'express';
import type { AuthRequest } from '../middleware/auth.middleware.ts';
import {
  notificationService,
  NotificationServiceError,
} from '../services/notification.service.ts';
import { parseNotificationIdParam } from '../validators/notification.validator.ts';

export async function listNotifications(req: AuthRequest, res: Response) {
  try {
    const payload = await notificationService.listUserNotifications(
      req.authUser!.id
    );
    res.json(payload);
  } catch (err) {
    console.error('Load notifications error:', err);
    res.status(500).json({ error: 'Unable to load notifications.' });
  }
}

export async function markNotificationRead(req: AuthRequest, res: Response) {
  try {
    const parsed = parseNotificationIdParam(req.params.id);
    if (!parsed.ok) {
      return res.status(parsed.status).json({ error: parsed.error });
    }

    const payload = await notificationService.markNotificationRead(
      parsed.id,
      req.authUser!.id
    );
    res.json(payload);
  } catch (err) {
    if (err instanceof NotificationServiceError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Mark notification read error:', err);
    res.status(500).json({ error: 'Unable to update notification.' });
  }
}

export async function markAllNotificationsRead(
  req: AuthRequest,
  res: Response
) {
  try {
    const payload = await notificationService.markAllNotificationsRead(
      req.authUser!.id
    );
    res.json(payload);
  } catch (err) {
    console.error('Mark all notifications read error:', err);
    res.status(500).json({ error: 'Unable to update notifications.' });
  }
}
