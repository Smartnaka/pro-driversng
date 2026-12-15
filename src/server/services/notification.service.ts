import {
  notificationRepository,
  type NotificationRepository,
} from '../repositories/notification.repository.ts';

export class NotificationServiceError extends Error {
  statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'NotificationServiceError';
    this.statusCode = statusCode;
  }
}

export class NotificationService {
  constructor(
    private readonly repo: NotificationRepository = notificationRepository
  ) {}

  async listUserNotifications(userId: number) {
    const rows = await this.repo.findByUserId(userId, 50);
    const unreadCount = rows.filter((n) => !n.isRead).length;
    return { notifications: rows, unreadCount };
  }

  async markNotificationRead(id: number, userId: number) {
    const updated = await this.repo.markAsRead(id, userId);
    if (!updated) {
      throw new NotificationServiceError(404, 'Notification not found.');
    }
    return { notification: updated };
  }

  async markAllNotificationsRead(userId: number) {
    await this.repo.markAllAsRead(userId);
    return { success: true as const };
  }
}

export const notificationService = new NotificationService();
