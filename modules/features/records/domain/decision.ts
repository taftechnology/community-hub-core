// Whether a certificate request is an adult's (ADR 0042 point 2). The server decides and a failure is
// closed: only a name that equals the requester's, or another adult's in a family with no minor,
// makes an adult's request. Everything else, a name nobody recognises included, is a child's.

/** The facts the decision needs, read from clear columns (people `readRequesterFamilyIn`). */
export interface FamilyFacts {
  readonly requesterIsMinor: boolean;
  readonly requesterName: string | null;
  readonly otherAdultNames: readonly string[];
  readonly householdHasMinor: boolean;
}

/** NFC, trimmed, inner whitespace collapsed, case-folded. */
export function normaliseName(name: string): string {
  return name.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();
}

export function isAdultsRequest(person: string, family: FamilyFacts | null): boolean {
  if (family === null || family.requesterIsMinor || family.householdHasMinor) {
    return false;
  }
  const wanted = normaliseName(person);
  if (wanted === "") {
    return false;
  }
  const known = [family.requesterName, ...family.otherAdultNames].flatMap((name) =>
    name === null ? [] : [normaliseName(name)],
  );
  return known.includes(wanted);
}
