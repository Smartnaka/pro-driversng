import type { Express } from 'express';

/**
 * All legacy monolithic API handlers have been extracted into modular domain
 * routers under `src/server/routes/*.routes.ts`.
 */
export function registerLegacyApiRoutes(_app: Express): void {
  // Intentionally empty after Phase 5 migration completion.
}
