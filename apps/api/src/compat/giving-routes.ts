import { randomBytes } from "node:crypto";

import { readCommunityFacts } from "@community-hub/community-info";
import { givingAppCheckoutBody } from "@community-hub/contracts/giving";
import {
  CHECKOUT_FREQUENCIES,
  CheckoutRefusal,
  checkGiftIn,
  paymentsReadyIn,
  readPublicCampaignsIn,
  type CheckoutFrequency,
  type CheckoutRefusalCode,
  type CheckoutSplitInput,
  type DonorGift,
  type PublicCampaign,
} from "@community-hub/giving";
import { findGivingAccountByCommunity } from "@community-hub/tenancy";

import { bearer } from "../auth-routes.js";
import type { GateRoute } from "../gate.js";
import { startGivingCheckout, type StartGivingCheckoutDeps } from "../giving-checkout.js";
import { givingCancelledPath, givingDonePath } from "../giving-return-routes.js";
import { GIVING_ENTITLEMENT } from "../giving-route-kit.js";
import type { MemberHandlers } from "../member-routes.js";
import {
  MOBILE_ENTITLEMENT,
  servePublicRead,
  type MobileHomePublicDeps,
  type PublicReadResult,
} from "../mobile-home-public-routes.js";
import { CLIENT_IP_HEADER, entitledIn, resolvePublicTarget } from "../public-submit-kit.js";
import { DEACTIVATED_MESSAGE } from "./auth-routes.js";
import { giveHeaders, giveMessagePage, givePage, type PageGift } from "./give-page.js";
import { readRefusal } from "./home-routes.js";
import {
  compatRoutes,
  legacyError,
  legacyJson,
  notAvailable,
  readLegacyBody,
  serviceUnavailable,
  tooMany,
  TOO_MANY_MESSAGE,
  type CompatDeps,
  type CompatSpec,
} from "./router.js";

// The app's giving calls (spec 2026-12-22-app-giving), in Laravel's shapes. The community comes from
// the host only. The donation call checks a gift and answers a link to the give page: it writes
// nothing and calls no provider. It never reads the donor's email or phone, and reads the name only
// to see whether it is "Anonymous". The history is the signed-in member's own: the handler goes by
// the account's address, so the address the app sends in the query is never read.

export type AppGivingDeps = {
  /** For `servePublicRead`: the community's listing and the app's read limit. */
  readonly home: Pick<
    MobileHomePublicDeps,
    "checkout" | "now" | "guardLog" | "tracer" | "config" | "limiter"
  >;
  /** Turnstile's site key, which the give page cannot do without. */
  readonly siteKey: string | undefined;
};

/** What the give page's checkout needs: the website checkout's own ports, and the API hostname. */
export type AppGivingPayDeps = StartGivingCheckoutDeps & {
  /** Stripe sends the donor back to pages on this hostname. */
  readonly apiHostname: string;
};

/** Preset gifts in dollars when a campaign sets none, as Laravel's app list has them. */
const DEFAULT_AMOUNTS = [5, 10, 15, 20];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---- What the app and the give page are told ----------------------------------------------------

export const CAMPAIGN_CLOSED_WORDS = "This cause is no longer taking gifts. Please choose another.";
export const NOT_READY_WORDS = "Giving isn't available right now. Please try again later.";
export const CHECK_GIFT_WORDS = "Please check your gift and try again.";
export const FORTNIGHTLY_WORDS =
  "Fortnightly gifts aren't available. Please choose weekly, monthly or yearly.";

const REFUSAL_WORDS: Record<CheckoutRefusalCode, string> = {
  campaign_not_found: CAMPAIGN_CLOSED_WORDS,
  campaign_closed: CAMPAIGN_CLOSED_WORDS,
  payments_not_ready: NOT_READY_WORDS,
  amount_out_of_range: "Please enter an amount from $1 to $100,000.",
  recurring_not_allowed: "This cause takes one-time gifts only.",
  splits_invalid: CHECK_GIFT_WORDS,
};

/** The words for a refused gift, from the checkout's own refusal code. */
export function refusalWords(code: CheckoutRefusalCode): string {
  return REFUSAL_WORDS[code];
}

const REPEATING_WORDS = "Repeating gifts aren't available for this parish yet. Please give once.";
const TURNSTILE_WORDS = "Please complete the check and try again.";
const PAYMENT_PAGE_WORDS =
  "We couldn't open the payment page. You haven't been charged. Please try again.";

/** The status of a refused checkout, as the website's route answers it. */
const REFUSAL_STATUS: Record<CheckoutRefusalCode, number> = {
  campaign_not_found: 404,
  campaign_closed: 409,
  payments_not_ready: 409,
  amount_out_of_range: 400,
  recurring_not_allowed: 400,
  splits_invalid: 400,
};

// ---- The gift -----------------------------------------------------------------------------------

export type AppGift = {
  /** The campaign's id, in lower case. */
  readonly campaign: string;
  readonly amountCents: number;
  readonly frequency: CheckoutFrequency;
  /** By name, as the app sends them: its list gives a split no id. */
  readonly splits: readonly CheckoutSplitInput[];
  readonly anonymous: boolean;
};

export type ParsedAppGift =
  { readonly ok: true; readonly gift: AppGift } | { readonly ok: false; readonly reason: string };

const FREQUENCIES = new Map<unknown, CheckoutFrequency>([
  ["weekly", "week"],
  ["monthly", "month"],
  ["yearly", "year"],
]);

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseSplits(value: unknown): CheckoutSplitInput[] | undefined {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const splits: CheckoutSplitInput[] = [];
  for (const item of value) {
    const split = record(item);
    const name = split?.["name"];
    const cents = split?.["amount"];
    if (typeof name !== "string" || typeof cents !== "number") {
      return undefined;
    }
    splits.push({ name, cents });
  }
  return splits;
}

/** The body of the app's donation call. Only the fields named here are ever read. */
export function parseAppGift(body: Record<string, unknown> | undefined): ParsedAppGift {
  const refused = (reason: string): ParsedAppGift => ({ ok: false, reason });
  const amount = body?.["amount"];
  const cause = body?.["cause"];
  const other = record(body?.["other_data"]);
  if (typeof amount !== "number" || typeof cause !== "string" || other === undefined) {
    return refused(CHECK_GIFT_WORDS);
  }
  const recurring = other["is_recurring"];
  const asked = other["frequency"];
  let frequency: CheckoutFrequency = "once";
  if (recurring !== false && asked !== undefined && asked !== null) {
    if (recurring !== true) {
      return refused(CHECK_GIFT_WORDS);
    }
    const known = FREQUENCIES.get(asked);
    if (known === undefined) {
      return refused(asked === "fortnightly" ? FORTNIGHTLY_WORDS : CHECK_GIFT_WORDS);
    }
    frequency = known;
  }
  const splits = parseSplits(other["split_details"]);
  if (splits === undefined) {
    return refused(CHECK_GIFT_WORDS);
  }
  // A slug would pass the checkout's own lookup, and the app only ever sends the id.
  if (!UUID.test(cause)) {
    return refused(CAMPAIGN_CLOSED_WORDS);
  }
  return {
    ok: true,
    gift: {
      campaign: cause.toLowerCase(),
      amountCents: amount,
      frequency,
      splits,
      anonymous: body?.["name"] === "Anonymous",
    },
  };
}

/** A split as the give link carries it: its place in the campaign's own list, and its cents. */
export type LinkSplit = { readonly index: number; readonly cents: number };

/**
 * The give page's address. It is built from the community's slug and the configured zone, and holds
 * the campaign, the amount, the frequency, the splits and the anonymous flag: nothing of the donor.
 * The values must already have passed the gift check.
 */
export function giveLink(input: {
  readonly slug: string;
  readonly zone: string;
  readonly campaign: string;
  readonly amountCents: number;
  readonly frequency: CheckoutFrequency;
  readonly splits: readonly LinkSplit[];
  readonly anonymous: boolean;
}): string {
  const query = [
    `c=${input.campaign}`,
    `a=${input.amountCents}`,
    `f=${input.frequency}`,
    ...input.splits.map((split) => `s=${split.index}:${split.cents}`),
    ...(input.anonymous ? ["n=1"] : []),
  ].join("&");
  return `https://${input.slug}.${input.zone}/api/mobile-app/give?${query}`;
}

// ---- The reads ----------------------------------------------------------------------------------

/**
 * Every giving call's read: `mobile.listing` and the app's read limit through `servePublicRead`,
 * then `module.giving`, both at one instant. A community without either is the router's one 404.
 */
export function serveGivingRead<T>(
  home: AppGivingDeps["home"],
  input: {
    readonly communityId: string;
    readonly address: string | undefined;
    readonly work: (
      tx: Parameters<typeof checkGiftIn>[0],
      scope: Parameters<typeof checkGiftIn>[1],
      now: Date,
    ) => Promise<T>;
  },
): Promise<PublicReadResult<T>> {
  const at = home.now();
  return servePublicRead<T>(
    { ...home, now: () => at },
    {
      communityId: input.communityId,
      address: input.address,
      work: async (tx, scope) =>
        (await entitledIn(tx, scope, GIVING_ENTITLEMENT, at, home.guardLog))
          ? input.work(tx, scope, at)
          : null,
    },
  );
}

/**
 * Whether an operator has recorded that Stripe's own donor emails are off. It is in the platform
 * schema, which the app role cannot read, so it is read before the community's transaction.
 */
export async function stripeEmailsOff(
  home: AppGivingDeps["home"],
  communityId: string,
): Promise<boolean> {
  const account = await home.checkout("platform", (sql) =>
    findGivingAccountByCommunity(
      sql as Parameters<typeof findGivingAccountByCommunity>[0],
      communityId,
    ),
  );
  return account?.stripeEmailsOffConfirmedAt != null;
}

function campaignAnswer(campaign: PublicCampaign) {
  return {
    id: campaign.id,
    title: campaign.title,
    description: campaign.description,
    is_recurring: campaign.allowRecurring,
    // Core holds a file id for an icon, and the app shows none.
    splits: campaign.splits.map((split) => ({
      name: split.name,
      icon: null,
      description: split.description ?? null,
    })),
    donation_amounts:
      campaign.presetAmountsCents.length === 0
        ? DEFAULT_AMOUNTS
        : campaign.presetAmountsCents.map((cents) => cents / 100),
  };
}

export function givingSpecs(deps: AppGivingDeps, zone: string | undefined): CompatSpec[] {
  const campaigns: CompatSpec["run"] = async ({ community, address }) => {
    const emailsOff = await stripeEmailsOff(deps.home, community.id);
    const result = await serveGivingRead(deps.home, {
      communityId: community.id,
      address,
      // Nothing while the parish cannot take a gift: a donor must not fill in a form that can
      // only fail.
      work: async (tx, scope, now) =>
        (await paymentsReadyIn(tx, scope, emailsOff))
          ? (await readPublicCampaignsIn(tx, scope, { now })).map(campaignAnswer)
          : [],
    });
    return result.kind === "ok"
      ? legacyJson(200, { success: true, data: result.body })
      : readRefusal(result);
  };

  const donate: CompatSpec["run"] = async ({ request, community, address }) => {
    const parsed = parseAppGift(await readLegacyBody(request));
    const emailsOff = await stripeEmailsOff(deps.home, community.id);
    const result = await serveGivingRead<{ readonly url: string } | { readonly reason: string }>(
      deps.home,
      {
        communityId: community.id,
        address,
        work: async (tx, scope, now) => {
          if (!parsed.ok) {
            return { reason: parsed.reason };
          }
          const { gift } = parsed;
          let splitNames: readonly string[];
          try {
            ({ splitNames } = await checkGiftIn(
              tx,
              scope,
              { ...gift, stripeEmailsOff: emailsOff },
              now,
            ));
          } catch (error) {
            // A value, not a throw: `servePublicRead` turns a thrown error into a 503.
            if (error instanceof CheckoutRefusal) {
              return { reason: refusalWords(error.code) };
            }
            throw error;
          }
          if (deps.siteKey === undefined || deps.siteKey.length === 0 || zone === undefined) {
            return { reason: NOT_READY_WORDS };
          }
          const url = giveLink({
            slug: community.slug,
            zone,
            campaign: gift.campaign,
            amountCents: gift.amountCents,
            frequency: gift.frequency,
            splits: gift.splits.map((s) => ({ index: splitNames.indexOf(s.name), cents: s.cents })),
            anonymous: gift.anonymous,
          });
          return { url };
        },
      },
    );
    if (result.kind !== "ok") {
      return readRefusal(result);
    }
    // No other key: the app sends a `donation` object's donor details elsewhere.
    return "url" in result.body
      ? legacyJson(200, { status: "success", url: result.body.url })
      : legacyJson(200, { status: "failed", reason: result.body.reason });
  };

  return [
    { method: "GET", path: "/mobile-app/campaigns", run: campaigns },
    { method: "POST", path: "/mobile-app/donation", bodyMaxBytes: 8_192, run: donate },
  ];
}

// ---- The give page and its checkout -------------------------------------------------------------

type LinkGift = Omit<AppGift, "splits"> & { readonly splits: readonly LinkSplit[] };

/** The give link's query, or nothing when it can't be read. */
function parseGiveQuery(query: URLSearchParams): LinkGift | undefined {
  const campaign = query.get("c") ?? "";
  const amount = query.get("a") ?? "";
  const frequency = query.get("f") as CheckoutFrequency;
  const anonymous = query.get("n");
  const splits = query.getAll("s").map((s) => /^(\d{1,2}):(\d{1,9})$/.exec(s));
  if (
    !UUID.test(campaign) ||
    !/^\d{1,9}$/.test(amount) ||
    !CHECKOUT_FREQUENCIES.includes(frequency) ||
    (anonymous !== null && anonymous !== "1") ||
    splits.length > 8 ||
    splits.includes(null)
  ) {
    return undefined;
  }
  return {
    campaign: campaign.toLowerCase(),
    amountCents: Number(amount),
    frequency,
    splits: splits.map((s) => ({ index: Number(s![1]), cents: Number(s![2]) })),
    anonymous: anonymous === "1",
  };
}

type GivePage =
  | { readonly refused: string }
  | { readonly parish: string; readonly title: string; readonly gift: PageGift };

/**
 * The link's gift, checked, with each index turned into the campaign's split name. This is the only
 * place that happens: the page posts the names it showed.
 */
async function readGivePage(
  tx: Parameters<typeof checkGiftIn>[0],
  scope: Parameters<typeof checkGiftIn>[1],
  input: { readonly gift: LinkGift; readonly stripeEmailsOff: boolean; readonly now: Date },
): Promise<GivePage> {
  const { gift, now } = input;
  const campaign = (await readPublicCampaignsIn(tx, scope, { now })).find(
    (c) => c.id === gift.campaign,
  );
  if (campaign === undefined) {
    return { refused: CAMPAIGN_CLOSED_WORDS };
  }
  const splits: CheckoutSplitInput[] = [];
  for (const { index, cents } of gift.splits) {
    const name = campaign.splits[index]?.name;
    if (name === undefined) {
      return { refused: CHECK_GIFT_WORDS };
    }
    splits.push({ name, cents });
  }
  try {
    // A repeated index is a repeated name, which the check refuses.
    await checkGiftIn(tx, scope, { ...gift, splits, stripeEmailsOff: input.stripeEmailsOff }, now);
  } catch (error) {
    // A value, not a throw: `servePublicRead` turns a thrown error into a 503.
    if (error instanceof CheckoutRefusal) {
      return { refused: refusalWords(error.code) };
    }
    throw error;
  }
  const facts = await readCommunityFacts(tx, scope);
  return {
    parish: facts.siteTitle ?? "Your parish",
    title: campaign.title,
    gift: {
      campaign: gift.campaign,
      amount_cents: gift.amountCents,
      frequency: gift.frequency,
      splits,
      anonymous: gift.anonymous,
    },
  };
}

function htmlAnswer(
  build: (nonce: string) => string,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  const nonce = randomBytes(16).toString("base64");
  return new Response(build(nonce), { status, headers: { ...giveHeaders(nonce), ...headers } });
}

function givePageSpecs(
  deps: AppGivingDeps,
  pay: AppGivingPayDeps,
  zone: string | undefined,
): CompatSpec[] {
  const page: CompatSpec["run"] = async ({ request, community, address }) => {
    let gift: LinkGift | undefined;
    const message = (words: string) => htmlAnswer((nonce) => giveMessagePage({ words, nonce }));
    // The browser shows whatever answers here, so a failure is a page too. Its "Try again" is built
    // from the parsed gift, never from the query as sent.
    const failed = (status: number, words: string, headers?: Record<string, string>) => {
      const retry =
        gift === undefined || zone === undefined
          ? undefined
          : giveLink({ ...gift, slug: community.slug, zone });
      return htmlAnswer(
        (nonce) => giveMessagePage({ words, nonce, ...(retry === undefined ? {} : { retry }) }),
        status,
        headers,
      );
    };
    try {
      gift = parseGiveQuery(new URL(request.url).searchParams);
      const emailsOff = await stripeEmailsOff(deps.home, community.id);
      const result = await serveGivingRead<GivePage>(deps.home, {
        communityId: community.id,
        address,
        work: async (tx, scope, now) =>
          gift === undefined
            ? { refused: CHECK_GIFT_WORDS }
            : readGivePage(tx, scope, { gift, stripeEmailsOff: emailsOff, now }),
      });
      if (result.kind === "not_found") {
        return notAvailable();
      }
      if (result.kind === "rate_limited") {
        const retryAfter = tooMany().headers.get("retry-after") ?? "60";
        return failed(429, TOO_MANY_MESSAGE, { "retry-after": retryAfter });
      }
      if (result.kind !== "ok") {
        return failed(503, PAYMENT_PAGE_WORDS);
      }
      const found = result.body;
      if ("refused" in found) {
        return message(found.refused);
      }
      const siteKey = deps.siteKey ?? "";
      try {
        return htmlAnswer((nonce) => givePage({ ...found, siteKey, nonce }));
      } catch {
        // No site key, or one outside the allowed shape: the checkout could never pass.
        return message(NOT_READY_WORDS);
      }
    } catch {
      return failed(503, PAYMENT_PAGE_WORDS);
    }
  };

  const checkout: CompatSpec["run"] = async ({ request, community }) => {
    const refused = (status: number, message: string) => legacyJson(status, { message });
    const type = (request.headers.get("content-type") ?? "").toLowerCase();
    if (!/^application\/json\s*(;|$)/.test(type)) {
      await request.body?.cancel().catch(() => undefined);
      return refused(415, CHECK_GIFT_WORDS);
    }
    const parsed = givingAppCheckoutBody.safeParse(await readLegacyBody(request));
    if (!parsed.success) {
      return refused(400, CHECK_GIFT_WORDS);
    }
    const body = parsed.data;
    // The app listing, before a Turnstile token is spent. The checkout itself checks giving.
    const listed = await resolvePublicTarget<true>(deps.home, {
      communityId: community.id,
      origin: undefined,
      entitlement: MOBILE_ENTITLEMENT,
      mode: "read",
      find: () => Promise.resolve(true),
    });
    if (!listed.ok) {
      return notAvailable();
    }
    const pages = `https://${pay.apiHostname}`;
    const result = await startGivingCheckout(pay, {
      turnstileToken: body.turnstile_token,
      communityId: community.id,
      campaign: body.campaign,
      amountCents: body.amount_cents,
      frequency: body.frequency,
      splits: body.splits,
      anonymous: body.anonymous,
      // Read exactly as the website's route reads it, so both count one address once.
      address: request.headers.get(CLIENT_IP_HEADER) ?? "unknown",
      returnUrls: () =>
        Promise.resolve({
          successUrl: `${pages}${givingDonePath(community.id)}?session_id={CHECKOUT_SESSION_ID}`,
          cancelUrl: `${pages}${givingCancelledPath(community.id)}`,
        }),
    });
    switch (result.kind) {
      case "started":
        return legacyJson(201, { url: result.url });
      case "turnstile_failed":
        return refused(403, TURNSTILE_WORDS);
      case "community_not_found":
        return notAvailable();
      case "rate_limited":
        return tooMany();
      case "refused":
        return refused(REFUSAL_STATUS[result.code], refusalWords(result.code));
      case "recurring_not_available":
        return refused(409, REPEATING_WORDS);
      case "payments_not_ready":
        return refused(409, NOT_READY_WORDS);
      case "turnstile_unavailable":
        return refused(503, PAYMENT_PAGE_WORDS);
      case "provider_unavailable":
        return refused(502, PAYMENT_PAGE_WORDS);
      case "unexpected":
        return refused(500, PAYMENT_PAGE_WORDS);
    }
  };

  return [
    { method: "GET", path: "/mobile-app/give", run: page },
    // Room for a Turnstile token and eight split names.
    { method: "POST", path: "/mobile-app/give/checkout", bodyMaxBytes: 8_192, run: checkout },
  ];
}

export function compatGivingRoutes(
  compat: CompatDeps,
  deps: AppGivingDeps,
  pay: AppGivingPayDeps,
): GateRoute[] {
  return compatRoutes(compat, [
    ...givingSpecs(deps, compat.communityHostZone),
    ...givePageSpecs(deps, pay, compat.communityHostZone),
  ]);
}

// ---- The donation history -----------------------------------------------------------------------

/** A gift as Laravel lists it. The donor's details are never read back, so they are null. */
function giftAnswer(gift: DonorGift) {
  return {
    id: gift.id,
    cause: gift.campaignTitle ?? "Deleted campaign",
    amount: gift.amountCents,
    currency: "aud",
    payment_type: gift.frequency === "once" ? "one_time" : "recurring",
    status: gift.status,
    // Six decimal places, as Laravel writes a time.
    donated_at: gift.donatedAt.toISOString().replace("Z", "000Z"),
    name: null,
    email: null,
    phone: null,
    donation_categories: null,
    other_data: null,
  };
}

export function givingHistorySpecs(handlers: Pick<MemberHandlers, "givingHistory">): CompatSpec[] {
  const history: CompatSpec["run"] = async ({ request, community, address }) => {
    const result = await handlers.givingHistory({
      communityId: community.id,
      accessToken: bearer(request),
      address,
    });
    switch (result.kind) {
      case "history":
        return legacyJson(200, {
          status: "success",
          data: {
            history: result.history.gifts.map(giftAnswer),
            stats: {
              currentYear: result.history.currentYearCents / 100,
              lastYear: result.history.lastYearCents / 100,
            },
          },
        });
      case "unauthenticated":
        return legacyJson(401, { message: "Unauthenticated." });
      case "blocked":
        return legacyError(403, DEACTIVATED_MESSAGE);
      case "not_available":
        return notAvailable();
      case "rate_limited":
        return tooMany();
      default:
        return serviceUnavailable();
    }
  };

  return [{ method: "GET", path: "/mobile-app/donation-history", run: history }];
}

export function compatGivingHistoryRoutes(
  compat: CompatDeps,
  handlers: Pick<MemberHandlers, "givingHistory">,
): GateRoute[] {
  return compatRoutes(compat, givingHistorySpecs(handlers));
}
