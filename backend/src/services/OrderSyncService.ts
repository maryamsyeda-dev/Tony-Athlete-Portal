/**
 * Centralized Shopify order → affiliate commission sync.
 * Used by manual backfill, scheduled sync, and manager/admin triggers.
 */

import { PrismaClient } from '@prisma/client';
import shopifyService, { ShopifyOrder } from './ShopifyService';
import { getCommissionableValue } from '../utils/orderValue';
import { isShippingOnlyCode, pickCommissionCode } from '../utils/affiliateCodeMatching';

const prisma = new PrismaClient();

const DEFAULT_COMMISSION_RATE = 0.10;

export interface OrderSyncResult {
  success: boolean;
  synced: number;
  skipped: number;
  errors: number;
  total: number;
  errorMessages: string[];
}

interface AffiliateMatch {
  affiliateId: string;
  commissionRate: number;
  couponId?: string;
}

async function buildAffiliateCodeMap(): Promise<{
  codeMap: Map<string, AffiliateMatch>;
  discountCodes: string[];
}> {
  const coupons = await prisma.coupon.findMany({
    where: { status: 'ACTIVE' },
    include: { affiliate: true },
  });

  const referralCodes = await prisma.referralCode.findMany({
    where: { isActive: true },
    include: { affiliate: true },
  });

  const codeMap = new Map<string, AffiliateMatch>();
  const discountCodes: string[] = [];

  for (const coupon of coupons) {
    if (isShippingOnlyCode(coupon.code)) continue;
    const key = coupon.code.toUpperCase();
    discountCodes.push(coupon.code);
    if (coupon.affiliate) {
      codeMap.set(key, {
        affiliateId: coupon.affiliateId,
        commissionRate: coupon.affiliate.commissionRate / 100 || DEFAULT_COMMISSION_RATE,
        couponId: coupon.id,
      });
    }
  }

  for (const ref of referralCodes) {
    const key = ref.code.toUpperCase();
    if (!codeMap.has(key)) {
      discountCodes.push(ref.code);
    }
    if (ref.affiliate) {
      codeMap.set(key, {
        affiliateId: ref.affiliateId,
        commissionRate: ref.affiliate.commissionRate / 100 || DEFAULT_COMMISSION_RATE,
      });
    }
  }

  return { codeMap, discountCodes };
}

async function persistOrder(
  order: ShopifyOrder & { storeId: string; matchedCode: string },
  match: AffiliateMatch
): Promise<'synced' | 'skipped'> {
  const orderId = order.id.toString();

  const existing = await prisma.affiliateOrder.findFirst({
    where: {
      OR: [{ orderId }, { shopifyOrderId: orderId }],
    },
  });

  if (existing) return 'skipped';

  const orderValue = getCommissionableValue(order);
  const commissionAmount = orderValue * match.commissionRate;

  await prisma.affiliateOrder.create({
    data: {
      affiliateId: match.affiliateId,
      referralCode: order.matchedCode,
      storeId: order.storeId,
      orderId,
      shopifyOrderId: orderId,
      shopifyOrderNumber: order.name,
      orderValue,
      subtotalPrice: parseFloat(order.subtotal_price || '0'),
      totalTax: parseFloat(order.total_tax || '0'),
      currency: order.currency,
      customerEmail: order.email || order.customer?.email,
      customerName: order.customer
        ? `${order.customer.first_name || ''} ${order.customer.last_name || ''}`.trim()
        : null,
      commissionAmount,
      commissionRate: match.commissionRate * 100,
      status: 'PENDING',
      financialStatus: order.financial_status,
      fulfillmentStatus: order.fulfillment_status,
      items: order.line_items,
      shippingAddress: order.shipping_address,
      discountCodes: order.discount_codes,
      referringSite: order.referring_site,
      note: order.note,
      tags: order.tags,
      orderCreatedAt: new Date(order.created_at),
    },
  });

  if (match.couponId) {
    await prisma.coupon.update({
      where: { id: match.couponId },
      data: { usage: { increment: 1 } },
    });
  }

  await prisma.affiliateProfile.update({
    where: { id: match.affiliateId },
    data: {
      totalConversions: { increment: 1 },
      totalEarnings: { increment: commissionAmount },
    },
  });

  return 'synced';
}

/**
 * Sync affiliate orders from Shopify for the given lookback window.
 */
export async function syncOrdersFromShopify(options: {
  days?: number;
  affiliateId?: string;
} = {}): Promise<OrderSyncResult> {
  const days = options.days ?? 90;
  const startDate = new Date();
  startDate.setDate(startDate.getDate() - days);

  const result: OrderSyncResult = {
    success: true,
    synced: 0,
    skipped: 0,
    errors: 0,
    total: 0,
    errorMessages: [],
  };

  const { codeMap, discountCodes } = await buildAffiliateCodeMap();

  if (discountCodes.length === 0) {
    return result;
  }

  const knownCodes = new Set(discountCodes.map((c) => c.toUpperCase()));

  let orders = await shopifyService.getOrdersByDiscountCodesAllStores(
    discountCodes,
    {
      created_at_min: startDate.toISOString(),
      paginate: true,
    }
  );

  if (options.affiliateId) {
    const affiliateCodes = new Set<string>();
    for (const [code, match] of codeMap.entries()) {
      if (match.affiliateId === options.affiliateId) {
        affiliateCodes.add(code);
      }
    }
    orders = orders.filter((o) =>
      affiliateCodes.has(o.matchedCode.toUpperCase())
    );
  }

  result.total = orders.length;

  for (const order of orders) {
    try {
      const matchedCode =
        pickCommissionCode(order.discount_codes, knownCodes) || order.matchedCode;
      if (isShippingOnlyCode(matchedCode)) {
        result.skipped++;
        continue;
      }

      const match = codeMap.get(matchedCode.toUpperCase());
      if (!match) {
        result.skipped++;
        continue;
      }

      const status = await persistOrder(
        { ...order, matchedCode },
        match
      );
      if (status === 'synced') result.synced++;
      else result.skipped++;
    } catch (err: any) {
      result.errors++;
      result.errorMessages.push(`Order ${order.id}: ${err.message}`);
      console.error(`[OrderSync] Error syncing order ${order.id}:`, err);
    }
  }

  // Update store sync timestamps
  const stores = await prisma.shopifyStore.findMany({ where: { isActive: true } });
  await Promise.all(
    stores.map((store) =>
      prisma.shopifyStore.update({
        where: { id: store.id },
        data: { lastSyncAt: new Date() },
      })
    )
  );

  result.success = result.errors === 0;
  return result;
}

export default { syncOrdersFromShopify };
