import { and, desc, eq } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import { notifications } from '../../db/schema.ts';

export class NotificationRepository {
  async findByUserId(userId: number, limit = 50) {
    return db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, userId))
      .orderBy(desc(notifications.createdAt))
      .limit(limit);
  }

  async markAsRead(id: number, userId: number) {
    const [updated] = await db
      .update(notifications)
      .set({ isRead: true })
      .where(and(eq(notifications.id, id), eq(notifications.userId, userId)))
      .returning();

    return updated ?? null;
  }

  async markAllAsRead(userId: number): Promise<void> {
    await db
      .update(notifications)
      .set({ isRead: true })
      .where(
        and(eq(notifications.userId, userId), eq(notifications.isRead, false))
      );
  }
}

export const notificationRepository = new NotificationRepository();
