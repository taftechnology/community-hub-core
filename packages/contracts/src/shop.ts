import { z } from "zod";

// The staff routes of the parish shop (spec 2026-12-28-commerce). Every id travels in a body.
// Amounts are whole cents.

const uuid = z.string().uuid();
const communitySlug = z.string().min(1).max(100);
const version = z.number().int().min(1);
const cents = z.number().int();

export const SHOP_PRODUCT_STATUSES = ["draft", "active", "sold_out", "inactive"] as const;
export const SHOP_CATEGORY_COLOURS = [
  "blue",
  "green",
  "orange",
  "violet",
  "pink",
  "fuchsia",
  "teal",
  "amber",
  "rose",
  "cyan",
] as const;

/** Why a write was refused with 409. */
export const SHOP_CONFLICT_CODES = [
  "conflict",
  "limit_reached",
  "name_taken",
  "sku_taken",
  "category_gone",
  "category_in_use",
  "abn_missing",
] as const;

const byId = z.object({ communitySlug, id: uuid }).strict();
const bare = z.object({ communitySlug }).strict();

// The server trims and measures the text; these bounds only limit the request.
const productFields = {
  name: z.string().max(500),
  sku: z.string().max(200).nullable().optional(),
  categoryId: uuid.nullable().optional(),
  description: z.string().max(10_000).nullable().optional(),
  priceCents: cents,
  costCents: cents.nullable().optional(),
  featured: z.boolean(),
  gstFree: z.boolean(),
  status: z.enum(SHOP_PRODUCT_STATUSES),
};

/** A picture as a save names it: an uploaded file of this community, and what it shows. */
const pictureInput = z
  .object({ fileId: uuid, alt: z.string().max(1000).nullable().optional() })
  .strict();

/** A key that is left out changes nothing. The server asks for the confirmation itself. */
const pictureFields = {
  main: pictureInput.nullable().optional(),
  gallery: z.array(pictureInput).max(12).optional(),
  noChildrenConfirmed: z.literal(true).optional(),
};

const picture = z
  .object({
    fileId: uuid,
    alt: z.string().nullable(),
    confirmed: z.boolean(),
    /** A private link, good for five minutes. */
    url: z.string().nullable(),
  })
  .strict();

const categoryFields = {
  name: z.string().max(500),
  description: z.string().max(1000).nullable().optional(),
  colour: z.enum(SHOP_CATEGORY_COLOURS),
};

export const shopProductsListBody = z
  .object({
    communitySlug,
    /** A part of a name or a SKU. */
    search: z.string().max(200).optional(),
    categoryId: uuid.optional(),
    cursor: z.string().max(200).optional(),
  })
  .strict();
export const shopProductsReadBody = byId;
export const shopProductsCreateBody = z
  .object({ communitySlug, ...productFields, ...pictureFields })
  .strict();
export const shopProductsUpdateBody = z
  .object({ communitySlug, id: uuid, version, ...productFields, ...pictureFields })
  .strict();
export const shopProductsDeleteBody = byId;
export const shopCategoriesListBody = bare;
export const shopCategoriesCreateBody = z.object({ communitySlug, ...categoryFields }).strict();
export const shopCategoriesUpdateBody = z
  .object({ communitySlug, id: uuid, version, ...categoryFields })
  .strict();
export const shopCategoriesDeleteBody = byId;
export const shopSettingsReadBody = bare;
export const shopSettingsSaveBody = z
  .object({
    communitySlug,
    pickupText: z.string().max(2000).nullable(),
    pricesIncludeGst: z.boolean(),
  })
  .strict();

export const shopProductsListResponse = z
  .object({
    products: z.array(
      z
        .object({
          id: uuid,
          version,
          status: z.enum(SHOP_PRODUCT_STATUSES),
          name: z.string(),
          sku: z.string().nullable(),
          categoryId: uuid.nullable(),
          categoryName: z.string().nullable(),
          priceCents: cents,
          featured: z.boolean(),
          gstFree: z.boolean(),
          sold: z.number().int().min(0),
          pictureUrl: z.string().nullable(),
        })
        .strict(),
    ),
    nextCursor: z.string().nullable(),
    cards: z.object({ total: z.number().int().min(0), active: z.number().int().min(0) }).strict(),
  })
  .strict();
export const shopProductsReadResponse = z
  .object({
    product: z
      .object({
        id: uuid,
        version,
        status: z.enum(SHOP_PRODUCT_STATUSES),
        name: z.string(),
        sku: z.string().nullable(),
        categoryId: uuid.nullable(),
        description: z.string().nullable(),
        priceCents: cents,
        costCents: cents.nullable(),
        featured: z.boolean(),
        gstFree: z.boolean(),
        main: picture.nullable(),
        gallery: z.array(picture),
      })
      .strict(),
  })
  .strict();
export const shopProductsCreateResponse = z.object({ id: uuid }).strict();
export const shopProductsUpdateResponse = z.object({ updated: z.literal(true) }).strict();
export const shopProductsDeleteResponse = z.object({ deleted: z.literal(true) }).strict();
export const shopCategoriesListResponse = z
  .object({
    categories: z.array(
      z
        .object({
          id: uuid,
          version,
          name: z.string(),
          description: z.string().nullable(),
          colour: z.enum(SHOP_CATEGORY_COLOURS),
          products: z.number().int().min(0),
        })
        .strict(),
    ),
  })
  .strict();
export const shopCategoriesCreateResponse = z.object({ id: uuid }).strict();
export const shopCategoriesUpdateResponse = z.object({ updated: z.literal(true) }).strict();
export const shopCategoriesDeleteResponse = z.object({ deleted: z.literal(true) }).strict();
export const shopSettingsReadResponse = z
  .object({
    pickupText: z.string().nullable(),
    pricesIncludeGst: z.boolean(),
    hasAbn: z.boolean(),
  })
  .strict();
export const shopSettingsSaveResponse = z.object({ saved: z.literal(true) }).strict();

export type ShopProductsListResponse = z.infer<typeof shopProductsListResponse>;
export type ShopProductsReadResponse = z.infer<typeof shopProductsReadResponse>;
export type ShopProductsCreateResponse = z.infer<typeof shopProductsCreateResponse>;
export type ShopProductsUpdateResponse = z.infer<typeof shopProductsUpdateResponse>;
export type ShopProductsDeleteResponse = z.infer<typeof shopProductsDeleteResponse>;
export type ShopCategoriesListResponse = z.infer<typeof shopCategoriesListResponse>;
export type ShopCategoriesCreateResponse = z.infer<typeof shopCategoriesCreateResponse>;
export type ShopCategoriesUpdateResponse = z.infer<typeof shopCategoriesUpdateResponse>;
export type ShopCategoriesDeleteResponse = z.infer<typeof shopCategoriesDeleteResponse>;
export type ShopSettingsReadResponse = z.infer<typeof shopSettingsReadResponse>;
export type ShopSettingsSaveResponse = z.infer<typeof shopSettingsSaveResponse>;
