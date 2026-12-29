import { MembershipError } from "./error.js";
import { line, paragraph } from "./text.js";
import { PLAN_STATUSES, PLAN_TYPES, type PlanStatus, type PlanType } from "./values.js";

export const PLAN_LIMIT = 50;
export const MAX_PLAN_NAME = 120;
export const MAX_PLAN_DESCRIPTION = 2000;
export const MAX_PLAN_FEATURES = 20;
export const MAX_PLAN_FEATURE = 120;
/** A$100,000. */
export const MAX_PRICE_CENTS = 10_000_000;

export interface PlanInput {
  readonly name: string;
  readonly type: PlanType;
  readonly priceCents: number;
  readonly partYearPrice: boolean;
  /** The month the year starts in, 1 to 12: a part-year price only. */
  readonly termStartMonth: number | null;
  readonly description: string | null;
  readonly features: readonly string[];
  readonly status: PlanStatus;
}

export interface RawPlanInput {
  readonly name: string;
  readonly type: string;
  readonly priceCents: number;
  readonly partYearPrice: boolean;
  readonly termStartMonth?: number | null | undefined;
  readonly description?: string | null | undefined;
  readonly features?: readonly string[] | undefined;
  readonly status: string;
}

function invalid(): never {
  throw new MembershipError("invalid_input");
}

/**
 * The name goes to GivingJar as a line description, so it is held to GivingJar's rule for public
 * text: no `@`, no `://`, and no seven digits with only spaces or signs between them. Full-width
 * characters are read as the plain ones.
 */
function holdsContactDetail(name: string): boolean {
  const text = name.normalize("NFKC");
  return (
    text.includes("@") ||
    text.includes("://") ||
    /\p{Nd}{7}/u.test(text.replace(/[\s\p{Pd}.()[\]{}/+,_]/gu, ""))
  );
}

/** The fields of a plan as they are stored, or `invalid_input`. */
export function parsePlan(input: RawPlanInput): PlanInput {
  const name = line(input.name, MAX_PLAN_NAME) ?? invalid();
  const features = (input.features ?? [])
    .map((feature) => line(feature, MAX_PLAN_FEATURE))
    .filter((feature) => feature !== null);
  if (
    holdsContactDetail(name) ||
    !(PLAN_TYPES as readonly string[]).includes(input.type) ||
    !(PLAN_STATUSES as readonly string[]).includes(input.status) ||
    !Number.isInteger(input.priceCents) ||
    input.priceCents < 0 ||
    input.priceCents > MAX_PRICE_CENTS ||
    typeof input.partYearPrice !== "boolean" ||
    features.length > MAX_PLAN_FEATURES
  ) {
    invalid();
  }
  let termStartMonth: number | null = null;
  if (input.partYearPrice) {
    const month = input.termStartMonth ?? 0;
    if (input.type !== "annual" || !Number.isInteger(month) || month < 1 || month > 12) {
      invalid();
    }
    termStartMonth = month;
  }
  return {
    name,
    type: input.type as PlanType,
    priceCents: input.priceCents,
    partYearPrice: input.partYearPrice,
    termStartMonth,
    description: paragraph(input.description, MAX_PLAN_DESCRIPTION),
    features,
    status: input.status as PlanStatus,
  };
}
