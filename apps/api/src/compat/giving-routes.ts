import {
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
import { GIVING_ENTITLEMENT } from "../giving-route-kit.js";
import type { MemberHandlers } from "../member-routes.js";
import {
  servePublicRead,
  type MobileHomePublicDeps,
  type PublicReadResult,
} from "../mobile-home-public-routes.js";
import { entitledIn } from "../public-submit-kit.js";
import { DEACTIVATED_MESSAGE } from "./auth-routes.js";
import { readRefusal } from "./home-routes.js";
import {
  compatRoutes,
  legacyError,
  legacyJson,
  notAvailable,
  readLegacyBody,
  serviceUnavailable,
  tooMany,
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

export function compatGivingRoutes(compat: CompatDeps, deps: AppGivingDeps): GateRoute[] {
  return compatRoutes(compat, givingSpecs(deps, compat.communityHostZone));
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
