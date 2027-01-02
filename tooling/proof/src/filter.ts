// The single output filter. Everything the harness prints or writes passes through here.
// A refusal names the kinds that matched, never the value.

export class FilterRefusal extends Error {
  readonly kinds: readonly string[];
  constructor(kinds: readonly string[]) {
    super(`output refused: ${kinds.join(", ")}`);
    this.name = "FilterRefusal";
    this.kinds = kinds;
  }
}

interface Known {
  zone: string | undefined;
  accountId: string | undefined;
  communitySlug: string | undefined;
}

const NOTHING_KNOWN: Known = { zone: undefined, accountId: undefined, communitySlug: undefined };

let known: Known = NOTHING_KNOWN;

function given(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

/**
 * Values typed or taken at run time. Held in memory only. A call sets the values it names and
 * leaves the others as they were, because they arrive at different steps of a run.
 */
export function setKnownValues(values: {
  zone?: string | undefined;
  accountId?: string | undefined;
  communitySlug?: string | undefined;
}): void {
  known = {
    zone: "zone" in values ? given(values.zone)?.toLowerCase() : known.zone,
    accountId: "accountId" in values ? given(values.accountId) : known.accountId,
    communitySlug:
      "communitySlug" in values ? given(values.communitySlug)?.toLowerCase() : known.communitySlug,
  };
}

export function clearKnownValues(): void {
  known = NOTHING_KNOWN;
  secretValues.clear();
}

const secretValues = new Set<string>();

/**
 * A secret the harness has just learned (set-up code, TOTP secret, a backup code, an invitation
 * token). Any later text that holds it is refused, whatever else surrounds it. Memory only.
 */
export function registerSecretValue(value: string): void {
  if (value !== "") {
    secretValues.add(value.toLowerCase());
  }
}

/** The given name every made-up child has. It is here so that `src` need not import a journey. */
export const MINOR_GIVEN_NAME = "Proofchild";

/** A shorter value is not covered: it would blank ordinary numbers and words. */
export const MIN_MASKED_LENGTH = 6;

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * One pattern per registered value, for covering it in a failure picture. A value matches with or
 * without hyphens or spaces between its characters, as a grouped code is shown. The patterns hold
 * the secrets: they are for a screenshot mask only, never to be logged or returned further.
 */
export function secretValuePatterns(): RegExp[] {
  const patterns: RegExp[] = [];
  for (const value of secretValues) {
    const characters = Array.from(value.replace(/[- ]/g, ""));
    if (characters.length >= MIN_MASKED_LENGTH) {
      patterns.push(new RegExp(characters.map(escapeRegExp).join("[- ]?"), "i"));
    }
  }
  return patterns;
}

// RFC 4648 base32 upper-case: the alphabet of the product's backup codes and TOTP secrets.
const B32 = "[A-Z2-7]";

const PATTERNS: readonly { kind: string; test: (text: string) => boolean }[] = [
  {
    kind: "secret-value",
    test: (t) => {
      const lower = t.toLowerCase();
      for (const value of secretValues) {
        if (lower.includes(value)) {
          return true;
        }
      }
      return false;
    },
  },
  { kind: "email-code", test: (t) => /(?<!\d)\d{8}(?!\d)/.test(t) },
  { kind: "totp-code", test: (t) => /(?<!\d)\d{6}(?!\d)/.test(t) },
  {
    kind: "backup-code",
    test: (t) => new RegExp(`(?<!${B32})${B32}(?:[ -]?${B32}){11}(?!${B32})`).test(t),
  },
  {
    kind: "base32-secret",
    test: (t) => new RegExp(`${B32}{16,}|${B32}{4}(?:[ -]${B32}{4}){3,}`).test(t),
  },
  { kind: "jwt", test: (t) => /eyJ[\w-]+\.[\w-]+\.[\w-]*/.test(t) },
  { kind: "at-sign", test: (t) => t.includes("@") },
  { kind: "zone", test: (t) => known.zone !== undefined && t.toLowerCase().includes(known.zone) },
  {
    kind: "uuid",
    test: (t) => /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(t),
  },
  { kind: "url", test: (t) => /\bhttps?:\/\//i.test(t) },
  {
    kind: "account-id",
    test: (t) => known.accountId !== undefined && t.includes(known.accountId),
  },
  {
    kind: "community-slug",
    test: (t) => known.communitySlug !== undefined && t.toLowerCase().includes(known.communitySlug),
  },
];

/** Keys whose number values are durations or counts, so a 6-digit value there is not a code. */
export const DECLARED_NUMERIC_KEYS: ReadonlySet<string> = new Set([
  "durationMs",
  "count",
  "passed",
  "failed",
  "skipped",
  "length",
]);

export function refusedKinds(text: string): string[] {
  // Also as it reads once compatibility forms are folded: a full-width @ is still an address.
  const folded = text.normalize("NFKC");
  return PATTERNS.filter((pattern) => pattern.test(text) || pattern.test(folded)).map(
    (pattern) => pattern.kind,
  );
}

/** Returns the text unchanged, or throws a FilterRefusal that names kinds only. */
export function assertSafe(text: string): string {
  const kinds = refusedKinds(text);
  if (kinds.length > 0) {
    throw new FilterRefusal(kinds);
  }
  return text;
}

/**
 * Walks a JSON-like value. Every string and key is checked in full. A number is checked as text
 * unless it sits under a declared duration or count key.
 */
export function assertSafeValue(value: unknown, key?: string): void {
  if (typeof value === "string") {
    assertSafe(value);
  } else if (typeof value === "number") {
    if (key === undefined || !DECLARED_NUMERIC_KEYS.has(key)) {
      assertSafe(String(value));
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      assertSafeValue(item, key);
    }
  } else if (typeof value === "object" && value !== null) {
    for (const [childKey, child] of Object.entries(value)) {
      assertSafe(childKey);
      assertSafeValue(child, childKey);
    }
  }
}
