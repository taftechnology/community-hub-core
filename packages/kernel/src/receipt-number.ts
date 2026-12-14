/** How a receipt number reads: the community's prefix, a dash, then the running number. */
export function formatReceiptNumber(prefix: string, sequence: number): string {
  return `${prefix}-${String(sequence)}`;
}
