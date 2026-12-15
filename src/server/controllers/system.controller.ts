import type { Request, Response } from 'express';
import { systemService } from '../services/system.service.ts';

export async function getHealth(_req: Request, res: Response) {
  res.json(systemService.getHealthStatus());
}

export async function getConfig(_req: Request, res: Response) {
  try {
    const config = await systemService.getPublicConfig();
    res.json(config);
  } catch (err) {
    console.error('Load config error:', err);
    res.status(500).json({ error: 'Unable to load runtime configuration.' });
  }
}
