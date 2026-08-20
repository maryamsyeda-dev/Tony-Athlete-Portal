/**
 * Affiliate code activation / deactivation lifecycle.
 * Used for monthly allowance code library workflow:
 * - Import as inactive library (no Shopify, no email)
 * - Activate → sync Shopify + set monthly expiry + email athlete
 * - Deactivate → remove from Shopify + return to library state
 */

import { PrismaClient, Coupon } from "@prisma/client";
import shopifyService from "../services/ShopifyService";
import emailService from "../services/EmailService";

const prisma = new PrismaClient();

/** Far-future expiry keeps library codes visible (list filters validUntil > now). */
export const LIBRARY_EXPIRY = new Date("2099-12-31T23:59:59.999Z");

export function getNextFifteenthExpiration(from = new Date()) {
  const expiration = new Date(
    from.getFullYear(),
    from.getMonth(),
    15,
    23,
    59,
    59,
    999
  );

  if (from.getTime() > expiration.getTime()) {
    expiration.setMonth(expiration.getMonth() + 1);
  }

  return expiration;
}

function parseDiscountMeta(code: Coupon) {
  const discountValue = parseFloat((code.discount || "").replace(/[^0-9.]/g, "")) || 0;
  const description = code.description || "";
  const looksFixed =
    (code.discount || "").includes("$") ||
    /\$\s*\d+/.test(description) ||
    /fixed/i.test(description);
  const valueType = looksFixed ? ("fixed_amount" as const) : ("percentage" as const);
  return { discountValue, valueType, hasDiscount: discountValue > 0 };
}

function parseAllowanceAmount(description?: string | null): number | undefined {
  if (!description) return undefined;
  const match = description.match(/\$(\d+(?:\.\d+)?)\s*allowance/i);
  return match ? parseFloat(match[1]) : undefined;
}

export type ActivationEmailCode = {
  code: string;
  discountText?: string;
  allowanceAmount?: number;
  freeShipping?: boolean;
  expiresAt?: Date | string | null;
  description?: string | null;
};

export function buildActivationEmailCode(code: {
  code: string;
  discount: string;
  description: string | null;
  freeShipping: boolean;
  validUntil: Date;
}): ActivationEmailCode {
  const { discountValue, valueType, hasDiscount } = parseDiscountMeta(code as Coupon);
  const hasFreeShipping = code.freeShipping === true;

  const discountText = hasDiscount
    ? valueType === "percentage"
      ? `${discountValue}% off`
      : `$${discountValue} off`
    : hasFreeShipping
      ? "Free shipping"
      : "Discount code";

  return {
    code: code.code,
    discountText,
    allowanceAmount: parseAllowanceAmount(code.description),
    freeShipping: hasFreeShipping,
    expiresAt: code.validUntil,
    description: code.description,
  };
}

/**
 * Send one activation email per athlete for the given activated codes.
 * Used after single or bulk activate so athletes are only notified on activation.
 */
export async function notifyAthletesOfActivatedCodes(
  activatedCodes: Array<{
    code: string;
    discount: string;
    description: string | null;
    freeShipping: boolean;
    validUntil: Date;
    affiliate?: {
      user?: {
        email: string | null;
        firstName: string | null;
      } | null;
    } | null;
  }>
): Promise<{ emailsSent: number; errors: string[] }> {
  const byEmail = new Map<
    string,
    { firstName: string; codes: ActivationEmailCode[] }
  >();

  for (const code of activatedCodes) {
    const email = code.affiliate?.user?.email?.trim();
    if (!email) continue;

    const entry = byEmail.get(email) || {
      firstName: code.affiliate?.user?.firstName || "there",
      codes: [],
    };
    entry.codes.push(buildActivationEmailCode(code));
    byEmail.set(email, entry);
  }

  let emailsSent = 0;
  const errors: string[] = [];

  for (const [email, { firstName, codes }] of byEmail.entries()) {
    try {
      await emailService.sendAffiliateDiscountAssignedEmail(
        email,
        firstName,
        codes
      );
      emailsSent++;
    } catch (err: any) {
      errors.push(`${email}: ${err.message || err}`);
      console.warn("Failed to send activation email:", err);
    }
  }

  return { emailsSent, errors };
}

export type LifecycleResult = {
  code: any;
  message: string;
  shopifyErrors: string[];
  newlyActivated: boolean;
};
export async function deactivateAffiliateCode(
  codeId: string
): Promise<LifecycleResult> {
  const code = await prisma.coupon.findUnique({ where: { id: codeId } });
  if (!code || !code.isAffiliate) {
    throw new Error("Affiliate code not found");
  }

  const shopifyErrors: string[] = [];

  if (code.syncedToShopify && code.shopifyPriceRuleIds) {
    const ids = code.shopifyPriceRuleIds as Record<string, any>;
    for (const [key, idValue] of Object.entries(ids)) {
      const actualStoreId = key.replace(/-shipping$/, "");
      try {
        await shopifyService.deleteDiscountSmart(actualStoreId, idValue);
      } catch (err: any) {
        shopifyErrors.push(`${actualStoreId}: ${err.message}`);
      }
    }
  }

  const updatedCode = await prisma.coupon.update({
    where: { id: codeId },
    data: {
      status: "INACTIVE",
      validUntil: LIBRARY_EXPIRY,
      syncedToShopify: false,
      shopifyPriceRuleIds: undefined,
      shopifyDiscountIds: undefined,
      syncedStores: [],
    },
    include: {
      affiliate: {
        include: {
          user: {
            select: { id: true, email: true, firstName: true, lastName: true },
          },
        },
      },
    },
  });

  const message =
    shopifyErrors.length > 0
      ? `Code deactivated in portal but failed to remove from some Shopify stores: ${shopifyErrors.join("; ")}`
      : "Code deactivated and removed from Shopify (stored in library)";

  return { code: updatedCode, message, shopifyErrors, newlyActivated: false };
}

/**
 * Activate a code: set monthly expiry, sync Shopify.
 * Emails are sent separately via notifyAthletesOfActivatedCodes so bulk
 * activate can group codes into one email per athlete.
 */
export async function activateAffiliateCode(
  codeId: string,
  options: { sendEmail?: boolean } = {}
): Promise<LifecycleResult> {
  const { sendEmail = false } = options;

  const code = await prisma.coupon.findUnique({
    where: { id: codeId },
    include: {
      affiliate: {
        include: {
          user: {
            select: { id: true, email: true, firstName: true, lastName: true },
          },
        },
      },
    },
  });

  if (!code || !code.isAffiliate) {
    throw new Error("Affiliate code not found");
  }

  const shopifyErrors: string[] = [];
  const expirationDate = getNextFifteenthExpiration();
  const { discountValue, valueType, hasDiscount } = parseDiscountMeta(code);
  const hasFreeShipping = code.freeShipping === true;

  let shopifyPriceRuleIds: Record<string, any> = {};
  let shopifyDiscountIds: Record<string, any> = {};
  let syncedStores: string[] = [];
  let syncedToShopify = code.syncedToShopify;

  // If already on Shopify with ACTIVE status, just update DB status/expiry
  if (code.status === "ACTIVE" && code.syncedToShopify) {
    const updatedCode = await prisma.coupon.update({
      where: { id: codeId },
      data: {
        status: "ACTIVE",
        validUntil: expirationDate,
      },
      include: {
        affiliate: {
          include: {
            user: {
              select: { id: true, email: true, firstName: true, lastName: true },
            },
          },
        },
      },
    });
    return {
      code: updatedCode,
      message: "Code already active on Shopify; expiry refreshed to next 15th",
      shopifyErrors: [],
      newlyActivated: false,
    };
  }

  // Remove stale Shopify IDs if re-activating after partial failure
  if (code.syncedToShopify && code.shopifyPriceRuleIds) {
    const ids = code.shopifyPriceRuleIds as Record<string, any>;
    for (const [key, idValue] of Object.entries(ids)) {
      const actualStoreId = key.replace(/-shipping$/, "");
      try {
        await shopifyService.deleteDiscountSmart(actualStoreId, idValue);
      } catch {
        // Ignore — may already be gone
      }
    }
  }

  const stores = shopifyService.getAllStores();
  const endsAt = expirationDate.toISOString();

  for (const store of stores) {
    try {
      if (hasFreeShipping && !hasDiscount) {
        const result = await shopifyService.createFreeShippingCodeGraphQL(store.id, {
          title: `Affiliate Shipping Code: ${code.code}`,
          code: code.code,
          startsAt: new Date().toISOString(),
          endsAt,
          oncePerCustomer: false,
          combinesWith: {
            orderDiscounts: true,
            productDiscounts: true,
          },
        });
        shopifyPriceRuleIds[store.id] = result.graphqlId;
        shopifyDiscountIds[store.id] = result.graphqlId;
        syncedStores.push(store.id);
      } else {
        const result = await shopifyService.createDiscountCodeGraphQL(store.id, {
          title: `Affiliate Code: ${code.code}`,
          code: code.code,
          valueType,
          value: hasDiscount ? discountValue : 0.01,
          startsAt: new Date().toISOString(),
          endsAt,
          oncePerCustomer: true,
          combinesWith: { shippingDiscounts: true },
        });
        shopifyPriceRuleIds[store.id] = result.graphqlId;
        shopifyDiscountIds[store.id] = result.graphqlId;
        syncedStores.push(store.id);

        if (hasFreeShipping && hasDiscount) {
          try {
            const shipResult = await shopifyService.createFreeShippingCodeGraphQL(
              store.id,
              {
                title: `Auto Free Shipping (Affiliate: ${code.code})`,
                code: `${code.code}-SHIP`,
                startsAt: new Date().toISOString(),
                endsAt,
                oncePerCustomer: false,
                combinesWith: {
                  orderDiscounts: true,
                  productDiscounts: true,
                },
              }
            );
            shopifyPriceRuleIds[`${store.id}-shipping`] = shipResult.graphqlId;
          } catch (fsErr: any) {
            shopifyErrors.push(`${store.name} (free shipping): ${fsErr.message}`);
          }
        }
      }
    } catch (err: any) {
      shopifyErrors.push(`${store.name}: ${err.message}`);
    }
  }

  syncedToShopify = syncedStores.length > 0;

  const updatedCode = await prisma.coupon.update({
    where: { id: codeId },
    data: {
      status: "ACTIVE",
      validUntil: expirationDate,
      syncedToShopify,
      shopifyPriceRuleIds:
        Object.keys(shopifyPriceRuleIds).length > 0 ? shopifyPriceRuleIds : undefined,
      shopifyDiscountIds:
        Object.keys(shopifyDiscountIds).length > 0 ? shopifyDiscountIds : undefined,
      syncedStores,
    },
    include: {
      affiliate: {
        include: {
          user: {
            select: { id: true, email: true, firstName: true, lastName: true },
          },
        },
      },
    },
  });

  if (sendEmail) {
    await notifyAthletesOfActivatedCodes([updatedCode]);
  }

  const message =
    shopifyErrors.length > 0
      ? `Code activated but failed to sync to some Shopify stores: ${shopifyErrors.join("; ")}`
      : syncedToShopify
        ? `Code activated and synced to Shopify through ${expirationDate.toLocaleDateString()}`
        : "Code activated in portal (Shopify sync unavailable)";

  return { code: updatedCode, message, shopifyErrors, newlyActivated: true };
}

export async function setAffiliateCodeStatus(
  codeId: string,
  status: "ACTIVE" | "INACTIVE",
  options: { sendEmail?: boolean } = {}
): Promise<LifecycleResult> {
  if (status === "INACTIVE") {
    return deactivateAffiliateCode(codeId);
  }
  // Default: send email on single activate; bulk passes sendEmail: false then groups
  return activateAffiliateCode(codeId, {
    sendEmail: options.sendEmail !== false,
  });
}
