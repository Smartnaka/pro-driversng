import { Router } from 'express';
import { getConfig, getHealth } from '../controllers/system.controller.ts';

export function createSystemRouter(): Router {
  const router = Router();

  router.get('/health', getHealth);
  router.get('/config', getConfig);

  return router;
}
