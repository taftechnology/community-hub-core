/** The weights of the ABN checksum (Australian Business Register). */
const WEIGHTS = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19] as const;

/**
 * An Australian Business Number: 11 digits whose weighted sum is a multiple of 89 after 1 is taken
 * from the first digit. Spaces are not accepted here; the form removes them first.
 */
export function isValidAbn(value: unknown): value is string {
  if (typeof value !== "string" || !/^[0-9]{11}$/.test(value)) {
    return false;
  }
  let sum = 0;
  for (let i = 0; i < 11; i += 1) {
    const digit = Number(value[i]) - (i === 0 ? 1 : 0);
    sum += digit * (WEIGHTS[i] ?? 0);
  }
  return sum % 89 === 0;
}

/** The form's text with spaces removed, or null when it is blank. */
export function normaliseAbn(value: string): string | null {
  const stripped = value.replace(/\s+/g, "");
  return stripped === "" ? null : stripped;
}
