/**
 * Register Shopify webhooks pointing at the production backend and backfill orders.
 * Usage: npx tsx scripts/register-shopify-webhooks.ts [--sync-only] [--days=90]
 */
import dotenv from 'dotenv';
dotenv.config();

import shopifyService from '../src/services/ShopifyService';
import { syncOrdersFromShopify } from '../src/services/OrderSyncService';

const BACKEND_URL = process.env.BACKEND_URL || 'https://tony-athlete-portal-vah5.vercel.app';
const STORE_IDS = ['store-usa', 'store-canada'];

async function main() {
  const syncOnly = process.argv.includes('--sync-only');
  const daysArg = process.argv.find((a) => a.startsWith('--days='));
  const days = daysArg ? Number(daysArg.split('=')[1]) : 90;

  console.log(`\nBackend URL: ${BACKEND_URL}`);
  console.log(`Webhook endpoint: ${BACKEND_URL}/api/shopify/webhooks/orders\n`);

  if (!syncOnly) {
    for (const storeId of STORE_IDS) {
      const store = shopifyService.getStore(storeId);
      if (!store) {
        console.error(`Store not found: ${storeId}`);
        continue;
      }

      console.log(`--- ${store.name} (${store.domain}) ---`);

      const before = await shopifyService.getWebhooks(storeId);
      console.log('Current webhooks:');
      for (const w of before) {
        if (w.topic?.startsWith('orders/') || w.topic === 'refunds/create') {
          console.log(`  [${w.id}] ${w.topic} -> ${w.address}`);
        }
      }

      const result = await shopifyService.registerWebhooks(storeId, BACKEND_URL);
      console.log('Registration result:', JSON.stringify(result, null, 2));

      const after = await shopifyService.getWebhooks(storeId);
      console.log('Updated webhooks:');
      for (const w of after) {
        if (w.topic?.startsWith('orders/') || w.topic === 'refunds/create') {
          console.log(`  [${w.id}] ${w.topic} -> ${w.address}`);
        }
      }
      console.log('');
    }
  }

  console.log(`--- Order backfill (last ${days} days) ---`);
  const syncResult = await syncOrdersFromShopify({ days });
  console.log(JSON.stringify(syncResult, null, 2));
}

main().catch((err) => {
  console.error('Failed:', err);
  process.exit(1);
});
