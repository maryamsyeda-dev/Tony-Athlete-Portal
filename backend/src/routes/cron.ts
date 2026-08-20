import express, { Router, Request, Response } from 'express';
import { syncOrdersFromShopify } from '../services/OrderSyncService';

const router: Router = express.Router();

/**
 * Vercel Cron: GET /api/cron/shopify-sync
 * Set CRON_SECRET in Vercel env and configure vercel.json cron.
 */
router.get('/shopify-sync', async (req: Request, res: Response) => {
  const authHeader = req.headers.authorization;
  const cronSecret = process.env.CRON_SECRET;

  if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const days = Number(req.query.days || 3);
    const result = await syncOrdersFromShopify({ days });
    console.log(`[Cron] Shopify sync: ${result.synced} synced, ${result.skipped} skipped`);
    res.json(result);
  } catch (error: any) {
    console.error('[Cron] Shopify sync failed:', error);
    res.status(500).json({ error: error.message || 'Sync failed' });
  }
});

export default router;
