import { CommerceError } from "./error.js";
import { line, paragraph } from "./text.js";
import { CATEGORY_COLOURS, PRODUCT_STATUSES, type CategoryColour } from "./values.js";
import type { ProductStatus } from "./values.js";

export const PRODUCT_LIMIT = 500;
export const CATEGORY_LIMIT = 50;
export const MAX_PRODUCT_NAME = 100;
export const MAX_SKU = 40;
export const MAX_PRODUCT_DESCRIPTION = 2000;
/** A$1.00, the least GivingJar takes, to A$10,000.00. */
export const MIN_PRICE_CENTS = 100;
export const MAX_PRICE_CENTS = 1_000_000;
export const MAX_CATEGORY_NAME = 60;
export const MAX_CATEGORY_DESCRIPTION = 200;
export const MAX_PICKUP_TEXT = 500;

export interface ProductInput {
  readonly name: string;
  readonly sku: string | null;
  readonly categoryId: string | null;
  readonly description: string | null;
  readonly priceCents: number;
  /** Staff only: no public answer carries it. */
  readonly costCents: number | null;
  readonly featured: boolean;
  readonly gstFree: boolean;
  readonly status: ProductStatus;
}

export interface RawProductInput {
  readonly name: string;
  readonly sku?: string | null | undefined;
  readonly categoryId?: string | null | undefined;
  readonly description?: string | null | undefined;
  readonly priceCents: number;
  readonly costCents?: number | null | undefined;
  readonly featured: boolean;
  readonly gstFree: boolean;
  readonly status: string;
}

export interface CategoryInput {
  readonly name: string;
  readonly description: string | null;
  readonly colour: CategoryColour;
}

export interface RawCategoryInput {
  readonly name: string;
  readonly description?: string | null | undefined;
  readonly colour: string;
}

function invalid(): never {
  throw new CommerceError("invalid_input");
}

function cents(value: number, min: number, max: number): number {
  return Number.isInteger(value) && value >= min && value <= max ? value : invalid();
}

/** The fields of a product as they are stored, or `invalid_input`. */
export function parseProduct(input: RawProductInput): ProductInput {
  if (!(PRODUCT_STATUSES as readonly string[]).includes(input.status)) {
    invalid();
  }
  const cost = input.costCents ?? null;
  return {
    name: line(input.name, MAX_PRODUCT_NAME) ?? invalid(),
    sku: line(input.sku, MAX_SKU),
    categoryId: input.categoryId ?? null,
    description: paragraph(input.description, MAX_PRODUCT_DESCRIPTION),
    priceCents: cents(input.priceCents, MIN_PRICE_CENTS, MAX_PRICE_CENTS),
    costCents: cost === null ? null : cents(cost, 0, MAX_PRICE_CENTS),
    featured: input.featured === true,
    gstFree: input.gstFree === true,
    status: input.status as ProductStatus,
  };
}

/** The fields of a category as they are stored, or `invalid_input`. */
export function parseCategory(input: RawCategoryInput): CategoryInput {
  if (!(CATEGORY_COLOURS as readonly string[]).includes(input.colour)) {
    invalid();
  }
  return {
    name: line(input.name, MAX_CATEGORY_NAME) ?? invalid(),
    description: line(input.description, MAX_CATEGORY_DESCRIPTION),
    colour: input.colour as CategoryColour,
  };
}

/** The pick-up text as stored: null when empty. */
export function parsePickupText(value: string | null | undefined): string | null {
  return paragraph(value, MAX_PICKUP_TEXT);
}
