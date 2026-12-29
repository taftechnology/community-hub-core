export interface TotalsLine {
  readonly priceCents: number;
  readonly quantity: number;
  readonly gstFree: boolean;
}

export interface OrderTotals {
  readonly totalCents: number;
  readonly gstCents: number;
  readonly itemCount: number;
}

/**
 * The GST inside an amount that includes it: one eleventh, to the nearest cent. Integers only; 11 is
 * odd, so there is never a half to decide.
 */
export function gstOfCents(taxableCents: number): number {
  return Math.floor((2 * taxableCents + 11) / 22);
}

/**
 * The GST of an order accepted for another amount than its own: in proportion, to the nearest
 * cent, a half up. Integers only; never more than the amount.
 */
export function scaledGstCents(gstCents: number, totalCents: number, takenCents: number): number {
  return Math.floor((2 * gstCents * takenCents + totalCents) / (2 * totalCents));
}

/** Amounts in cents. GST is taken once, from the total of the lines that carry it. */
export function orderTotals(lines: readonly TotalsLine[], pricesIncludeGst: boolean): OrderTotals {
  let totalCents = 0;
  let taxableCents = 0;
  let itemCount = 0;
  for (const line of lines) {
    const amount = line.priceCents * line.quantity;
    totalCents += amount;
    taxableCents += line.gstFree ? 0 : amount;
    itemCount += line.quantity;
  }
  return { totalCents, gstCents: pricesIncludeGst ? gstOfCents(taxableCents) : 0, itemCount };
}
