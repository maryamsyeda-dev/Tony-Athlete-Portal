/**
 * ShopifySyncScheduler - Handles scheduled auto-sync of Shopify orders
 *
 * On Vercel serverless, use the /api/cron/shopify-sync endpoint instead of
 * the in-process interval (which does not persist between invocations).
 */

import { syncOrdersFromShopify } from './OrderSyncService';

const SYNC_INTERVAL = 60 * 60 * 1000;

let isSchedulerRunning = false;
let syncIntervalId: NodeJS.Timeout | null = null;

async function syncAllStores(days = 2) {
  const result = await syncOrdersFromShopify({ days });
  return {
    success: result.success,
    storesSynced: 1,
    ordersProcessed: result.synced,
    errors: result.errorMessages,
    synced: result.synced,
    skipped: result.skipped,
    total: result.total,
  };
}

function startScheduler(): void {
  if (isSchedulerRunning || process.env.VERCEL) {
    if (process.env.VERCEL) {
      console.log('[Shopify Sync] Skipping in-process scheduler on Vercel — use cron endpoint');
    }
    return;
  }

  console.log('[Shopify Sync] Starting scheduler (hourly sync)');
  isSchedulerRunning = true;

  syncAllStores(2).catch(console.error);

  syncIntervalId = setInterval(() => {
    syncAllStores(2).catch(console.error);
  }, SYNC_INTERVAL);
}

function stopScheduler(): void {
  if (!isSchedulerRunning) return;

  if (syncIntervalId) {
    clearInterval(syncIntervalId);
    syncIntervalId = null;
  }

  isSchedulerRunning = false;
  console.log('[Shopify Sync] Scheduler stopped');
}

function getSchedulerStatus(): { running: boolean; interval: string } {
  return {
    running: isSchedulerRunning,
    interval: '1 hour',
  };
}

async function triggerSync(days = 90) {
  return syncAllStores(days);
}

export default {
  startScheduler,
  stopScheduler,
  getSchedulerStatus,
  triggerSync,
  syncAllStores,
};
