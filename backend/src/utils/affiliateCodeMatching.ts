/** Free-shipping companion codes (e.g. ATHLETE-SHIP) do not earn product commission. */
export function isShippingOnlyCode(code: string): boolean {
  return code.toUpperCase().endsWith('-SHIP');
}

/** Prefer the product discount code when an order has both discount + shipping codes. */
export function pickCommissionCode(
  discountCodes: Array<{ code: string }> | undefined,
  knownCodes: Set<string>
): string | null {
  if (!discountCodes?.length) return null;

  const matches = discountCodes.filter((dc) =>
    knownCodes.has(dc.code.toUpperCase())
  );
  if (matches.length === 0) return null;

  const productCode = matches.find((dc) => !isShippingOnlyCode(dc.code));
  return (productCode ?? matches[0]).code;
}
