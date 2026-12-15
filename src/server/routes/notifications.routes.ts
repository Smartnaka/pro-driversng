import { Router } from 'express';
import {
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from '../controllers/notifications.controller.ts';
import { requireAuth } from '../middleware/auth.middleware.ts';

export function createNotificationsRouter(): Router {
  const router = Router();

  router.get('/', requireAuth, listNotifications);
  router.patch('/:id/read', requireAuth, markNotificationRead);
  router.post('/read-all', requireAuth, markAllNotificationsRead);

  return router;
}
