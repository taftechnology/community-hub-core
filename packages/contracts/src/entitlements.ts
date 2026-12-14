import { z } from "zod";

const slug = z.string().min(1);
export const ENTITLEMENT_KEY_PATTERN = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;

const entitlementKey = z.string().max(64).regex(ENTITLEMENT_KEY_PATTERN);

export type EntitlementKind = "boolean" | "limit";

export type EntitlementCatalogueEntry = {
  readonly key: string;
  readonly name: string;
  readonly kind: EntitlementKind;
  readonly description: string;
};

function entry<const K extends string>(
  key: K,
  name: string,
  kind: EntitlementKind,
  description: string,
): {
  readonly key: K;
  readonly name: string;
  readonly kind: EntitlementKind;
  readonly description: string;
} {
  return { key, name, kind, description };
}

/**
 * Every entitlement key the code checks or architecture section 10.2 names.
 * The ops console and the parish Module Toggles page take names from here.
 */
export const ENTITLEMENT_CATALOGUE = [
  entry(
    "module.engagement",
    "Engagement",
    "boolean",
    "Events, notices, bulletins and service times.",
  ),
  entry("module.giving", "Giving", "boolean", "Campaigns, donations, receipts and giving reports."),
  entry("module.forms", "Forms", "boolean", "Online forms and their submissions."),
  entry("module.content", "Content", "boolean", "Pages and media for the community."),
  entry("module.membership", "Membership", "boolean", "Membership records and renewals."),
  entry("module.volunteers", "Volunteers", "boolean", "Volunteer rosters and sign-ups."),
  entry("module.records", "Records", "boolean", "Sacramental and parish records."),
  entry("module.commerce", "Commerce", "boolean", "Shop and paid products."),
  entry("people.directory", "Contacts and members", "boolean", "The contact and member directory."),
  entry(
    "people.households",
    "Family records",
    "boolean",
    "Households, family records and life events.",
  ),
  entry("people.custom_fields", "Custom fields", "boolean", "Extra fields on contact records."),
  entry("groups.basic", "Groups", "boolean", "Groups and their members."),
  entry("communications.email", "Email", "boolean", "Email to the community's people."),
  entry(
    "communications.push",
    "Push notifications",
    "boolean",
    "Push notifications to the mobile app.",
  ),
  entry("giving.one_off", "One-off giving", "boolean", "One-off donations."),
  entry("giving.recurring", "Recurring giving", "boolean", "Recurring donations."),
  entry("giving.tax_receipts", "Tax receipts", "boolean", "Tax receipts for donations."),
  entry(
    "safeguarding.incidents",
    "Safeguarding incidents",
    "boolean",
    "Safeguarding incident records.",
  ),
  entry("website.jellycube", "Website", "boolean", "The community's public website."),
  entry("mobile.listing", "Mobile app listing", "boolean", "A listing in the shared mobile app."),
  entry(
    "mobile.whitelabel",
    "White-label mobile app",
    "boolean",
    "The community's own branded mobile app.",
  ),
  entry(
    "sms.monthly",
    "SMS per month",
    "limit",
    "Text messages the community can send each month.",
  ),
] as const;

export type EntitlementKey = (typeof ENTITLEMENT_CATALOGUE)[number]["key"];

const CATALOGUE_BY_KEY: ReadonlyMap<string, EntitlementCatalogueEntry> = new Map(
  ENTITLEMENT_CATALOGUE.map((item) => [item.key, item]),
);

export function isCatalogueKey(value: string): value is EntitlementKey {
  return CATALOGUE_BY_KEY.has(value);
}

export function catalogueEntry(key: string): EntitlementCatalogueEntry | undefined {
  return CATALOGUE_BY_KEY.get(key);
}

export const listEntitlementsBody = z
  .object({
    communitySlug: slug,
  })
  .strict();

export const toggleEntitlementBody = z
  .object({
    communitySlug: slug,
    key: entitlementKey,
    enabled: z.boolean(),
  })
  .strict();
