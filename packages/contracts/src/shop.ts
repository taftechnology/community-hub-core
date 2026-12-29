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

// ---- Orders ---------------------------------------------------------------------------------

export const SHOP_ORDER_STATUSES = ["new", "ready", "completed", "cancelled"] as const;

/** Why something could not be done with an order (409). A refund's refusals are `error`. */
export const SHOP_ORDER_CONFLICT_CODES = [
  "conflict",
  "needs_checking",
  "not_held",
  "amount_unknown",
  "refunded",
  "disputed",
  "refund_pending",
  "not_finished",
  "no_receipt",
  "no_buyer_email",
  "receipt_pending",
] as const;

const orderStatus = z.enum(SHOP_ORDER_STATUSES);
const sendStatus = z.enum(["pending", "sent", "failed"]);
const at = z.string().datetime();

export const shopOrdersListBody = z
  .object({
    communitySlug,
    /** An order number, with or without "#", or a whole email. */
    search: z.string().max(300).optional(),
    /** `check` lists only the orders waiting on "Check the payment". */
    status: z.enum([...SHOP_ORDER_STATUSES, "check"]).optional(),
    cursor: z.string().max(200).optional(),
  })
  .strict();
export const shopOrdersReadBody = byId;
export const shopOrdersStatusBody = z
  .object({ communitySlug, id: uuid, version, status: orderStatus, emailBuyer: z.boolean() })
  .strict();
export const shopOrdersRefundBody = z
  .object({
    communitySlug,
    id: uuid,
    /** Left out, the whole of what is left. */
    amountCents: cents.min(1).max(10_000_000).optional(),
  })
  .strict();
export const shopOrdersAcceptBody = byId;
export const shopOrdersDeleteBody = byId;
export const shopOrdersResendReceiptBody = byId;
export const shopOrdersAlertReadBody = bare;
/** For the caller only: no body can name another user. */
export const shopOrdersAlertSaveBody = z.object({ communitySlug, on: z.boolean() }).strict();

const count = z.number().int().min(0);

export const shopOrdersListResponse = z
  .object({
    orders: z.array(
      z
        .object({
          id: uuid,
          number: z.number().int(),
          name: z.string().nullable(),
          paidAt: at,
          itemCount: count,
          totalCents: cents,
          status: orderStatus,
          needsCheck: z.boolean(),
          refunded: z.boolean(),
          disputed: z.boolean(),
        })
        .strict(),
    ),
    nextCursor: z.string().nullable(),
    cards: z
      .object({
        new: count,
        ready: count,
        completed: count,
        cancelled: count,
        needsCheck: count,
      })
      .strict(),
  })
  .strict();
export const shopOrdersReadResponse = z
  .object({
    order: z
      .object({
        id: uuid,
        version,
        number: z.number().int(),
        status: orderStatus,
        needsCheck: z.boolean(),
        name: z.string().nullable(),
        email: z.string().nullable(),
        phone: z.string().nullable(),
        note: z.string().nullable(),
        /** Only for a caller who may see people. */
        personId: uuid.nullable(),
        paidAt: at,
        items: z.array(
          z
            .object({
              name: z.string(),
              sku: z.string().nullable(),
              priceCents: cents,
              quantity: z.number().int(),
              gstFree: z.boolean(),
            })
            .strict(),
        ),
        totalCents: cents,
        gstCents: cents,
        gstIncluded: z.boolean(),
        payment: z
          .object({
            /** Null when core doesn't know what was taken. */
            takenCents: cents.nullable(),
            refundedCents: cents,
            refundableCents: cents,
            pendingRefundCents: cents.nullable(),
            dispute: z.enum(["none", "open", "lost"]),
          })
          .strict()
          .nullable(),
        receipt: z.object({ status: sendStatus.nullable(), sentAt: at.nullable() }).strict(),
        changes: z.array(
          z
            .object({
              status: orderStatus,
              at,
              /** "system" when Stripe's event made it. */
              by: z.enum(["staff", "system"]),
              /** Null when the staff member has no contact here. */
              byName: z.string().nullable(),
              emailRequested: z.boolean(),
            })
            .strict(),
        ),
        actions: z
          .object({
            changeStatus: z.boolean(),
            accept: z.boolean(),
            refund: z.boolean(),
            delete: z.boolean(),
            resendReceipt: z.boolean(),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();
export const shopOrdersStatusResponse = z
  .object({
    changed: z.boolean(),
    version,
    email: z.enum(["queued", "no_address", "none"]),
  })
  .strict();
export const shopOrdersRefundResponse = z
  .object({ refundedCents: cents, status: z.enum(["refunded", "partly_refunded"]) })
  .strict();
export const shopOrdersAcceptResponse = z.object({ accepted: z.literal(true) }).strict();
export const shopOrdersDeleteResponse = z.object({ deleted: z.literal(true) }).strict();
export const shopOrdersResendReceiptResponse = z.object({ queued: z.literal(true) }).strict();
export const shopOrdersAlertReadResponse = z.object({ on: z.boolean() }).strict();
export const shopOrdersAlertSaveResponse = z.object({ saved: z.literal(true) }).strict();

export type ShopOrdersListResponse = z.infer<typeof shopOrdersListResponse>;
export type ShopOrdersReadResponse = z.infer<typeof shopOrdersReadResponse>;
export type ShopOrdersStatusResponse = z.infer<typeof shopOrdersStatusResponse>;
export type ShopOrdersRefundResponse = z.infer<typeof shopOrdersRefundResponse>;
export type ShopOrdersAcceptResponse = z.infer<typeof shopOrdersAcceptResponse>;
export type ShopOrdersDeleteResponse = z.infer<typeof shopOrdersDeleteResponse>;
export type ShopOrdersResendReceiptResponse = z.infer<typeof shopOrdersResendReceiptResponse>;
export type ShopOrdersAlertReadResponse = z.infer<typeof shopOrdersAlertReadResponse>;
export type ShopOrdersAlertSaveResponse = z.infer<typeof shopOrdersAlertSaveResponse>;

// ---- Buying on the parish's website (no session) -------------------------------------------

/** The most one order may come to: A$10,000.00. The server refuses more. */
export const SHOP_ORDER_MAX_CENTS = 1_000_000;

export const publicShopQuery = z.object({ community: uuid }).strict();

/**
 * Checkout. No price: the server works out every amount, and only compares `expectedTotalCents`,
 * the total the buyer saw. `.strict` refuses anything else. The typed fields are only bounded here;
 * the server judges each and names the wrong one.
 */
export const publicShopCheckoutBody = z
  .object({
    community: uuid,
    items: z
      .array(z.object({ productId: uuid, quantity: z.number().int().min(1).max(99) }).strict())
      .min(1)
      .max(20)
      .refine(
        (items) => new Set(items.map((i) => i.productId.toLowerCase())).size === items.length,
      ),
    expectedTotalCents: z.number().int().min(0).max(2_000_000_000),
    name: z.string().max(1000),
    email: z.string().max(1000),
    phone: z.string().max(1000).nullable().optional(),
    note: z.string().max(20_000).nullable().optional(),
    /** The "I am 18 or over" box, which must be ticked. It is not stored. */
    adult: z.literal(true),
    /** As a gift's: a path on the parish's own site, one slash first. */
    return_path: z
      .string()
      .min(1)
      .max(200)
      .regex(/^\/(?!\/)[A-Za-z0-9\-._~/%]*$/),
    turnstile_token: z.string().min(1).max(2048),
  })
  .strict();
export type PublicShopCheckoutBody = z.infer<typeof publicShopCheckoutBody>;

/** The payment page. */
export const publicShopCheckoutResponse = z.object({ url: z.string() }).strict();
export type PublicShopCheckoutResponse = z.infer<typeof publicShopCheckoutResponse>;

/**
 * The 409 when the total differs or a product can't be bought: today's basket. A product the
 * website doesn't show has no name and no price here.
 */
export const publicShopBasketChanged = z
  .object({
    error: z.literal("basket_changed"),
    items: z.array(
      z
        .object({
          productId: uuid,
          name: z.string().nullable(),
          priceCents: z.number().int().nullable(),
          available: z.boolean(),
        })
        .strict(),
    ),
    /** Of the products that can be bought, at today's prices. */
    totalCents: z.number().int(),
  })
  .strict();
export type PublicShopBasketChanged = z.infer<typeof publicShopBasketChanged>;

// The public lists are allow-lists: never the cost, the number sold, the SKU or a file's id.
const publicProduct = z
  .object({
    id: uuid,
    categoryId: uuid.nullable(),
    name: z.string(),
    description: z.string().nullable(),
    priceCents: z.number().int(),
    featured: z.boolean(),
    soldOut: z.boolean(),
    /** Public addresses, the main picture first. */
    pictures: z.array(z.object({ url: z.string(), alt: z.string().nullable() }).strict()),
  })
  .strict();
const publicCategory = z
  .object({
    id: uuid,
    name: z.string(),
    description: z.string().nullable(),
    colour: z.enum(SHOP_CATEGORY_COLOURS),
  })
  .strict();
const publicShop = {
  categories: z.array(publicCategory),
  pickupText: z.string().nullable(),
  /** Whether an order can be paid for now. Never why not. */
  buying: z.boolean(),
};

export const publicShopProductsResponse = z
  .object({ products: z.array(publicProduct), ...publicShop })
  .strict();
export type PublicShopProductsResponse = z.infer<typeof publicShopProductsResponse>;

export const publicShopProductResponse = z
  .object({ product: publicProduct, ...publicShop })
  .strict();
export type PublicShopProductResponse = z.infer<typeof publicShopProductResponse>;

/** What the return page is told: nothing about the person. */
export const publicShopOrderResponse = z
  .object({
    number: z.number().int(),
    items: z.array(
      z
        .object({ name: z.string(), priceCents: z.number().int(), quantity: z.number().int() })
        .strict(),
    ),
    totalCents: z.number().int(),
    pickupText: z.string().nullable(),
    state: z.enum(["confirming", "paid", "not_paid"]),
  })
  .strict();
export type PublicShopOrderResponse = z.infer<typeof publicShopOrderResponse>;
