import { z } from "zod";

import { ENTITLEMENT_KEY_PATTERN } from "./entitlements.js";

const bytes = z.string().min(1);

export const enrolmentStartBody = z.strictObject({
  email: z.string().min(1),
});
export const opsEnrolmentStartBody = enrolmentStartBody;

export const enrolmentVerifyBody = z.strictObject({
  email: z.string().min(1),
  emailCode: z.string().min(1),
  enrolmentCode: z.string().min(1),
});
export const opsEnrolmentVerifyBody = enrolmentVerifyBody;

export const passkeyRegisterOptionsBody = z.strictObject({});
export const opsPasskeyRegisterOptionsBody = passkeyRegisterOptionsBody;

export const passkeyRegisterVerifyBody = z.strictObject({
  clientDataJSON: bytes,
  attestationObject: bytes,
});
export const opsPasskeyRegisterVerifyBody = passkeyRegisterVerifyBody;

export const passkeyAuthenticateOptionsBody = z.strictObject({});
export const opsPasskeyAuthenticateOptionsBody = passkeyAuthenticateOptionsBody;

export const passkeyAuthenticateVerifyBody = z.strictObject({
  credentialId: bytes,
  clientDataJSON: bytes,
  authenticatorData: bytes,
  signature: bytes,
});
export const opsPasskeyAuthenticateVerifyBody = passkeyAuthenticateVerifyBody;

export const sessionRefreshBody = z.strictObject({});
export const opsSessionRefreshBody = sessionRefreshBody;

export const sessionEndBody = z.strictObject({});
export const opsSessionEndBody = sessionEndBody;

export const expiresInResponse = z.strictObject({
  expiresIn: z.number().int().nonnegative(),
});
export const opsExpiresInResponse = expiresInResponse;

export const enrolmentStatusResponse = z.strictObject({
  status: z.enum(["enrolment", "activated"]),
});
export const opsEnrolmentStatusResponse = enrolmentStatusResponse;
export const enrolmentVerifyResponse = enrolmentStatusResponse;
export const opsEnrolmentVerifyResponse = enrolmentStatusResponse;

export const activatedResponse = z.strictObject({
  activated: z.boolean(),
});
export const opsActivatedResponse = activatedResponse;
export const passkeyRegisterVerifyResponse = activatedResponse;
export const opsPasskeyRegisterVerifyResponse = activatedResponse;

export const passkeyRegisterOptionsResponse = z.strictObject({
  challenge: bytes,
  rp: z.strictObject({
    id: z.string(),
    name: z.string(),
  }),
  user: z.strictObject({
    id: bytes,
    name: z.string(),
    displayName: z.string(),
  }),
  pubKeyCredParams: z.array(
    z.strictObject({
      type: z.literal("public-key"),
      alg: z.number().int(),
    }),
  ),
  attestation: z.literal("none"),
  authenticatorSelection: z.strictObject({
    userVerification: z.enum(["preferred", "required"]),
    residentKey: z.literal("required"),
  }),
  excludeCredentials: z.array(
    z.strictObject({
      type: z.literal("public-key"),
      id: bytes,
    }),
  ),
});
export const opsPasskeyRegisterOptionsResponse = passkeyRegisterOptionsResponse;
export type PasskeyRegisterOptionsResponse = z.infer<typeof passkeyRegisterOptionsResponse>;

export const passkeyAuthenticateOptionsResponse = z.strictObject({
  challenge: bytes,
  rpId: z.string(),
  userVerification: z.literal("required").optional(),
});
export const opsPasskeyAuthenticateOptionsResponse = passkeyAuthenticateOptionsResponse;
export type PasskeyAuthenticateOptionsResponse = z.infer<typeof passkeyAuthenticateOptionsResponse>;

export const rolesResponse = z.strictObject({
  roles: z.array(z.string()),
});
export const opsRolesResponse = rolesResponse;
export const meResponse = rolesResponse;
// The operator's own answer also says whether support requests are switched on, so the console can
// hide the Support link while they are off (spec 2026-12-12-ops-support-requests).
export const opsMeResponse = z.strictObject({
  roles: z.array(z.string()),
  supportRequests: z.boolean(),
});

export const directoryCommunitySchema = z.strictObject({
  id: z.string(),
  slug: z.string(),
  // Null for a community created before names existed.
  name: z.string().nullable(),
  typeKey: z.string(),
  typeLabel: z.string(),
  suspended: z.boolean(),
});

// The billing summary of one organisation, the derived billing state with the plan and the number
// of communities it is billed for. Sent only to an operator who holds `ops.billing.view`.
export const BILLING_STATE_KEYS = [
  "invoiced",
  "none",
  "ok",
  "retrying",
  "grace",
  "read_only",
] as const;
export const directoryBillingSchema = z.strictObject({
  state: z.enum(BILLING_STATE_KEYS),
  planLookupKey: z.string().nullable(),
  quantity: z.number().int().nullable(),
});
export type DirectoryBilling = z.infer<typeof directoryBillingSchema>;

export const directoryOrganisationSchema = z.strictObject({
  id: z.string(),
  slug: z.string(),
  name: z.string().nullable(),
  kind: z.string(),
  region: z.string(),
  // An ISO 8601 time, or null for an organisation that existed before creation dates were kept.
  createdAt: z.string().nullable(),
  // Present only for an operator who holds `ops.billing.view`: absent for everyone else. Null when
  // the organisation has no billing account.
  billing: directoryBillingSchema.nullable().optional(),
  communities: z.array(directoryCommunitySchema),
});

export const directoryResponse = z.strictObject({
  organisations: z.array(directoryOrganisationSchema),
  truncated: z.boolean(),
});
export const opsDirectoryResponse = directoryResponse;

// The support reset of a staff member's second factor (spec "Support reset (ops console)"). The
// options body is empty. The reset body carries the address, the ticket reference and a passkey
// assertion of the operator. The address is only a string here: the route checks its format after
// the operator's role and before the passkey, so a malformed one answers 400 and says nothing about
// any account. The ticket reference is an ASCII id that carries no personal data.
const ticketReference = z.string().regex(/^[A-Za-z0-9-]{3,32}$/);

export const opsSecondFactorResetOptionsBody = passkeyAuthenticateOptionsBody;

export const opsSecondFactorResetBody = z.strictObject({
  email: z.string().min(1).max(254),
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

export type OpsSecondFactorResetBody = z.infer<typeof opsSecondFactorResetBody>;

// Every reset marks the person and answers their single-use set-up code, once.
export const opsSecondFactorResetResponse = z.strictObject({
  code: z.string().min(1),
});

export type OpsSecondFactorResetResponse = z.infer<typeof opsSecondFactorResetResponse>;

// Support issuance of a single-use set-up code for a marked staff member (spec D16). Follows the
// same options and request structure as the support reset, returning
// `{ code }` once on success.
export const opsSecondFactorSetupCodeOptionsBody = passkeyAuthenticateOptionsBody;

export const opsSecondFactorSetupCodeBody = z.strictObject({
  email: z.string().min(1).max(254),
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

export type OpsSecondFactorSetupCodeBody = z.infer<typeof opsSecondFactorSetupCodeBody>;

export const opsSecondFactorSetupCodeResponse = z.strictObject({
  code: z.string().min(1),
});

export type OpsSecondFactorSetupCodeResponse = z.infer<typeof opsSecondFactorSetupCodeResponse>;

// Communities, community types and the first owner (spec "ops-communities"). Every route is a POST on
// a fixed path, with IDs in the body only. The owner's address is in the create body and nowhere else:
// no answer here has a field for it. Names, slugs and types are checked in full by the tenancy module
// after the passkey, so these schemas only bound their size.
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const shortText = z.string().min(1).max(200);

export const opsCommunityCreateOptionsBody = passkeyAuthenticateOptionsBody;

export const opsCommunityCreateBody = z
  .strictObject({
    organisation: z.union([
      z.strictObject({
        new: z.strictObject({
          name: shortText,
          slug: shortText,
          several: z.boolean(),
        }),
      }),
      z.strictObject({ existingId: uuid }),
    ]),
    community: z.strictObject({
      name: shortText,
      slug: shortText,
      typeKey: shortText,
    }),
    ownerEmail: z.string().min(1).max(254).optional(),
    // How a new client pays: by card (self_serve) or by invoice.
    billingMode: z.enum(["self_serve", "invoiced"]).optional(),
    ticketReference,
    assertion: passkeyAuthenticateVerifyBody,
  })
  .refine((body) => "new" in body.organisation === (body.ownerEmail !== undefined), {
    message: "ownerEmail is required for a new organisation and refused for an existing one",
    path: ["ownerEmail"],
  })
  .refine((body) => "new" in body.organisation === (body.billingMode !== undefined), {
    message: "billingMode is required for a new organisation and refused for an existing one",
    path: ["billingMode"],
  });

export type OpsCommunityCreateBody = z.infer<typeof opsCommunityCreateBody>;

export const opsCommunityCreateResponse = z.strictObject({
  organisationId: uuid,
  communityId: uuid,
  owner: z.enum(["marked", "none"]),
  // For a new client, how it is set to pay. A create sent again keeps the mode already stored, so
  // this can differ from the one sent.
  billingMode: z.enum(["self_serve", "invoiced"]).optional(),
  // The community exists, but Stripe could not be brought in step. Reconcile billing repairs it.
  billing: z.literal("failed").optional(),
});

export type OpsCommunityCreateResponse = z.infer<typeof opsCommunityCreateResponse>;

// The four reasons the database checks list; a test in the API pins that they match.
export const SUSPENSION_REASON_KEYS = ["non_payment", "client_request", "abuse", "other"] as const;

export const opsOrganisationGetBody = z.strictObject({ organisationId: uuid });

export const opsOrganisationDetailCommunitySchema = z
  .strictObject({
    id: z.string(),
    slug: z.string(),
    name: z.string().nullable(),
    typeKey: z.string(),
    typeLabel: z.string(),
    verticalPack: z.string(),
    // Whether the community is suspended and why: both null, or both set. `suspendedAt` is an ISO 8601
    // time. The console shows Suspend or Unsuspend from it.
    suspendedAt: z.string().nullable(),
    suspendedReason: z.enum(SUSPENSION_REASON_KEYS).nullable(),
  })
  .refine(
    (community) => (community.suspendedAt === null) === (community.suspendedReason === null),
    {
      message: "suspendedAt and suspendedReason are set together",
      path: ["suspendedReason"],
    },
  );

// What the organisation's Stripe collection should be, from its communities, and what Stripe says it
// is. `unknown` means Stripe could not be read. The whole object is null when the organisation has
// no live self-serve subscription, so there is nothing to compare. `quantityMismatch` is present
// only when Stripe bills a number that is not the number of communities.
export const opsBillingCollectionSchema = z.strictObject({
  expected: z.enum(["paused", "active"]),
  actual: z.enum(["paused", "active", "unknown"]),
  // The schedule Community Hub recorded against the one Stripe shows on the subscription.
  scheduleDrift: z.enum(["none", "released_in_stripe", "unrecorded"]).optional(),
  quantityMismatch: z
    .strictObject({
      communities: z.number().int().nonnegative(),
      billed: z.number().int().nonnegative(),
    })
    .optional(),
});

export type OpsBillingCollection = z.infer<typeof opsBillingCollectionSchema>;

export const opsOrganisationDetailResponse = z.strictObject({
  id: z.string(),
  slug: z.string(),
  name: z.string().nullable(),
  kind: z.string(),
  region: z.string(),
  // An ISO 8601 time, or null for an organisation that existed before creation dates were kept.
  createdAt: z.string().nullable(),
  communities: z.array(opsOrganisationDetailCommunitySchema),
  billingCollection: opsBillingCollectionSchema.nullable(),
});

export type OpsOrganisationDetailResponse = z.infer<typeof opsOrganisationDetailResponse>;

export const opsOrganisationUpdateBody = z.strictObject({
  organisationId: uuid,
  name: shortText,
});

export const opsCommunityUpdateBody = z
  .strictObject({
    communityId: uuid,
    name: shortText.optional(),
    typeKey: shortText.optional(),
    verticalPack: shortText.optional(),
  })
  .refine(
    (body) =>
      body.name !== undefined || body.typeKey !== undefined || body.verticalPack !== undefined,
    { message: "name, typeKey or verticalPack is required" },
  );

export const opsCommunityTypesListBody = passkeyAuthenticateOptionsBody;

export const opsCommunityTypeSchema = z.strictObject({
  key: z.string(),
  label: z.string(),
  defaultVerticalPack: z.string(),
  communityCount: z.number().int().nonnegative(),
});

export const opsCommunityTypesListResponse = z.array(opsCommunityTypeSchema);

export const opsCommunityTypeCreateBody = z.strictObject({
  key: shortText,
  label: shortText,
  defaultVerticalPack: shortText,
});

// Suspend and unsuspend a community (spec D3). Both are POSTs with the ids in the body, a ticket and a
// fresh passkey of the operator, and answer what happened to the organisation's Stripe collection.

export const opsCommunityLifecycleOptionsBody = passkeyAuthenticateOptionsBody;

export const opsCommunitySuspendBody = z.strictObject({
  communityId: uuid,
  reason: z.enum(SUSPENSION_REASON_KEYS),
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

export type OpsCommunitySuspendBody = z.infer<typeof opsCommunitySuspendBody>;

export const opsCommunityUnsuspendBody = z.strictObject({
  communityId: uuid,
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

export type OpsCommunityUnsuspendBody = z.infer<typeof opsCommunityUnsuspendBody>;

// `audit: "failed"` means the suspension stands but its row in the organisation's own audit log could
// not be written; the operator event and the history row are then the record.
export const opsCommunitySuspendResponse = z.strictObject({
  billing: z.enum(["paused", "unchanged", "failed"]),
  audit: z.literal("failed").optional(),
});

export type OpsCommunitySuspendResponse = z.infer<typeof opsCommunitySuspendResponse>;

export const opsCommunityUnsuspendResponse = z.strictObject({
  billing: z.enum(["resumed", "unchanged", "failed"]),
  audit: z.literal("failed").optional(),
});

export type OpsCommunityUnsuspendResponse = z.infer<typeof opsCommunityUnsuspendResponse>;

// Reconcile billing (spec "Billing reconcile"): the operator's button for when the organisation's
// Stripe collection or quantity does not match its communities. It uses the lifecycle options for its
// passkey. `updated` means only the quantity changed.
export const opsOrganisationBillingReconcileBody = z.strictObject({
  organisationId: uuid,
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

export type OpsOrganisationBillingReconcileBody = z.infer<
  typeof opsOrganisationBillingReconcileBody
>;

export const opsOrganisationBillingReconcileResponse = z.strictObject({
  billing: z.enum(["paused", "resumed", "updated", "unchanged", "failed"]),
});

export type OpsOrganisationBillingReconcileResponse = z.infer<
  typeof opsOrganisationBillingReconcileResponse
>;

// Operators and the audit view (spec "ops-operators"). Every route is a POST on a fixed path, with
// IDs in the body. An address appears only in the `find` and `grant` request bodies and in no answer.
// The ticket reference is the same fixed-format id as the other console writes.
export const OPERATOR_ROLE_KEYS = [
  "platform_admin",
  "platform_support",
  "platform_security",
] as const;

const operatorRoleKey = z.enum(OPERATOR_ROLE_KEYS);

// At least one role, each known, none twice.
const operatorRoleKeys = z
  .array(operatorRoleKey)
  .min(1)
  .refine((keys) => new Set(keys).size === keys.length, { message: "roleKeys must be unique" });

// Revoked operators are listed only when asked for.
export const opsOperatorsListBody = z.strictObject({ includeRevoked: z.boolean().optional() });
export const opsOperatorsOptionsBody = passkeyAuthenticateOptionsBody;

export const opsOperatorFindBody = z.strictObject({
  email: z.string().min(1).max(254),
});

export const opsOperatorGrantBody = z.strictObject({
  email: z.string().min(1).max(254),
  roleKeys: operatorRoleKeys,
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

export type OpsOperatorGrantBody = z.infer<typeof opsOperatorGrantBody>;

export const opsOperatorRevokeBody = z.strictObject({
  userId: uuid,
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

export type OpsOperatorRevokeBody = z.infer<typeof opsOperatorRevokeBody>;

export const opsOperatorRecoverBody = z.strictObject({
  userId: uuid,
  roleKeys: operatorRoleKeys,
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

export type OpsOperatorRecoverBody = z.infer<typeof opsOperatorRecoverBody>;

// The roles the operator should hold afterwards. May be empty so that identity can refuse it with
// the word `empty` (use Revoke); each known, none twice.
export const opsOperatorRolesBody = z.strictObject({
  userId: uuid,
  roleKeys: z
    .array(operatorRoleKey)
    .refine((keys) => new Set(keys).size === keys.length, { message: "roleKeys must be unique" }),
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

// Send a new enrolment link to a waiting operator. The answer carries no code and no address.
export const opsOperatorEnrolmentLinkBody = z.strictObject({
  userId: uuid,
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

export type OpsOperatorEnrolmentLinkBody = z.infer<typeof opsOperatorEnrolmentLinkBody>;

export type OpsOperatorRolesBody = z.infer<typeof opsOperatorRolesBody>;

export const OPERATOR_ROLE_STATUSES = ["active", "pending", "window_closed", "revoked"] as const;

export const opsOperatorRosterRoleSchema = z.strictObject({
  roleKey: operatorRoleKey,
  status: z.enum(OPERATOR_ROLE_STATUSES),
  // ISO 8601; null once the role is active.
  enrolmentExpiresAt: z.string().nullable(),
});

export const opsOperatorRosterRowSchema = z.strictObject({
  userId: uuid,
  roles: z.array(opsOperatorRosterRoleSchema),
  passkeyCount: z.number().int().nonnegative(),
  lastSignedInAt: z.string().nullable(),
  grantedAt: z.string(),
  // Set only on a revoked operator: when their last roles were revoked.
  revokedAt: z.string().nullable(),
  isYou: z.boolean(),
});

export const opsOperatorsListResponse = z.strictObject({
  operators: z.array(opsOperatorRosterRowSchema),
});

export type OpsOperatorsListResponse = z.infer<typeof opsOperatorsListResponse>;

export const opsOperatorFindResponse = z.strictObject({ userId: uuid });

// The code is shown once and never stored in the clear; the window end is an ISO 8601 time.
export const opsOperatorGrantResponse = z.strictObject({
  userId: uuid,
  enrolmentCode: z.string().min(1),
  enrolmentExpiresAt: z.string(),
});

export type OpsOperatorGrantResponse = z.infer<typeof opsOperatorGrantResponse>;

export const opsOperatorRecoverResponse = z.strictObject({
  enrolmentCode: z.string().min(1),
  enrolmentExpiresAt: z.string(),
});

export type OpsOperatorRecoverResponse = z.infer<typeof opsOperatorRecoverResponse>;

// The words the console error bodies carry: `{"error": <word>}`.
export const OPERATOR_ERROR_WORDS = [
  "fresh_required",
  "self",
  "already_operator",
  "enrolment_open",
  "last_holder",
  "forbidden_role",
  "empty",
  "unchanged",
  "not_active",
  "already_enrolled",
  "email_failed",
] as const;

export const opsOperatorErrorResponse = z.strictObject({ error: z.enum(OPERATOR_ERROR_WORDS) });

export const MAX_AUDIT_EVENTS_LIMIT = 100;

export const opsAuditEventsBody = z.strictObject({
  subjectId: uuid.optional(),
  // Only events that name this organisation as their target (the organisation page's "View all").
  organisationId: uuid.optional(),
  // Only this action. A known action only: an unknown one is refused. An action named here is
  // returned even when it is a routine one and routine events are off.
  action: z
    .string()
    .refine((value) => Object.hasOwn(OPERATOR_ACTION_LABELS, value), "unknown action")
    .optional(),
  includeRoutine: z.boolean().optional(),
  cursor: z.string().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(MAX_AUDIT_EVENTS_LIMIT).optional(),
});

export type OpsAuditEventsBody = z.infer<typeof opsAuditEventsBody>;

export const opsAuditEventSchema = z.strictObject({
  id: z.string(),
  userId: uuid,
  actorUserId: uuid.nullable(),
  targetUserId: uuid.nullable(),
  targetOrganisationId: uuid.nullable(),
  targetCommunityId: uuid.nullable(),
  // A free string: a later chunk may add an action before its label is listed.
  action: z.string().min(1),
  roleKey: operatorRoleKey.nullable(),
  ticketReference: z.string().nullable(),
  requestId: z.string().nullable(),
  occurredAt: z.string(),
});

export type OpsAuditEvent = z.infer<typeof opsAuditEventSchema>;

export const opsAuditEventsResponse = z.strictObject({
  events: z.array(opsAuditEventSchema),
  nextCursor: z.string().nullable(),
});

export type OpsAuditEventsResponse = z.infer<typeof opsAuditEventsResponse>;

// Action names in words, one list for the console. A test pins that every action the database
// allows has a label; an action without one is shown by its key (`operatorActionLabel`).
export const OPERATOR_ACTION_LABELS: Readonly<Record<string, string>> = {
  granted: "Operator access granted",
  revoked: "Operator access revoked",
  recovery_regrant: "Operator access recovered",
  enrolment_started: "Enrolment started",
  passkey_registered: "Passkey registered",
  activated: "Operator activated",
  signed_in: "Signed in",
  sign_in_refused: "Sign-in refused",
  signed_out: "Signed out",
  second_factor_reset: "Second factor reset",
  setup_code_issue: "Set-up code issued",
  enrolment_link_sent: "Enrolment link sent",
  community_create: "Community created",
  organisation_update: "Organisation updated",
  community_update: "Community updated",
  community_type_create: "Community type created",
  community_suspend: "Community suspended",
  community_unsuspend: "Community unsuspended",
  billing_reconcile: "Billing reconciled",
  price_tag: "Price tagged",
  price_create: "Price created",
  price_change: "Price changed",
  price_sync: "Price synced",
  tax_settings_change: "GST settings changed",
  tax_rate_apply: "GST rate applied",
  setup_fee_mark_paid: "Setup fee marked paid",
  billing_to_card: "Client changed to pay by card",
  billing_to_invoice: "Client changed to pay by invoice",
  special_price_set: "Special pricing given",
  special_price_cancel: "Special pricing cancelled",
  special_price_end: "Special pricing ended early",
  setup_fee_override: "Setup fee changed for a client",
  price_move: "Client moved to the current price",
  price_move_cancel: "Price move cancelled",
  price_move_run: "Price move run started",
  support_request_open: "Support request opened",
  support_request_answer: "Support request answered",
  support_request_close: "Support request closed",
  support_text_remove: "Support text removed",
  giving_receipt_default_update: "Receipt wording default changed",
  giving_stripe_emails_off: "Stripe donor emails recorded off",
  entitlements_plan_set: "Plan set",
  admin_session_started: "Admin session started",
  admin_session_ended: "Admin session ended",
  entitlements_add_on_add: "Add-on added",
  entitlements_add_on_remove: "Add-on removed",
  entitlements_exception_grant: "Contract exception granted",
  entitlements_exception_revoke: "Contract exception revoked",
  entitlements_allocation_add: "Module allocated to a community",
  entitlements_allocation_remove: "Module removed from a community",
  entitlements_allocate_all: "Every module allocated to every community",
  app_create: "Mobile app created",
  app_update: "Mobile app changed",
  app_listing_set: "Mobile app listing changed",
  website_template_upload: "Website template uploaded",
  website_template_update: "Website template changed",
  website_template_delete: "Website template deleted",
};

/**
 * How many characters of an ID the console shows. The passkey label of an operator uses the same
 * short form, so the two can be matched.
 */
const SHORT_ID_LENGTH = 12;

export function shortId(id: string): string {
  return id.slice(0, SHORT_ID_LENGTH);
}

export function operatorActionLabel(action: string): string {
  return Object.hasOwn(OPERATOR_ACTION_LABELS, action) ? OPERATOR_ACTION_LABELS[action]! : action;
}

// Plan prices, the setup fee and GST (spec "ops-plan-prices"). Every route is a POST on a fixed
// path with IDs in the body. Amounts are integer cents in AUD: a fraction of a cent, zero and more
// than AUD 100,000 are refused here, before anything else runs. No answer carries personal data:
// organisation IDs, Stripe Price IDs, amounts and dates only.
export const OPS_PRICE_KEYS = ["starter", "growth", "setup_fee"] as const;
export type OpsPriceKey = (typeof OPS_PRICE_KEYS)[number];

const opsPriceKey = z.enum(OPS_PRICE_KEYS);
const opsAmountMinor = z.number().int().min(1).max(10_000_000);
const opsGstRateBps = z.number().int().min(0).max(5000);
// A Stripe Price ID: letters, digits and underscores only.
const opsStripePriceId = z.string().regex(/^[A-Za-z0-9_]{1,255}$/);

export const opsBillingOptionsBody = passkeyAuthenticateOptionsBody;
export const opsBillingPricesListBody = z.strictObject({});
export const opsBillingPricesSyncBody = z.strictObject({});
export const opsBillingSettingsGetBody = z.strictObject({});

export const opsBillingPricesTagBody = z.strictObject({
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

export const opsBillingPricesCreateBody = z.strictObject({
  priceKey: opsPriceKey,
  amountMinor: opsAmountMinor,
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

export const opsBillingPricesChangeBody = z.strictObject({
  priceKey: opsPriceKey,
  amountMinor: opsAmountMinor,
  // The Price the operator was looking at. The API refuses the change if it is no longer current.
  expectedCurrentPriceId: opsStripePriceId,
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

export const opsBillingPricesSyncRecordBody = z.strictObject({
  priceKey: opsPriceKey,
  // The Price the operator saw in the preview.
  stripePriceId: opsStripePriceId,
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

export const opsBillingSettingsChangeBody = z.strictObject({
  gstRateBps: opsGstRateBps,
  pricesIncludeGst: z.boolean(),
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

export const opsBillingOrganisationGetBody = z.strictObject({ organisationId: uuid });

export const opsBillingOrganisationApplyTaxRateBody = z.strictObject({
  organisationId: uuid,
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

export const opsBillingOrganisationSetupFeePaidBody = opsBillingOrganisationApplyTaxRateBody;

// How a client pays: by card (`self_serve`) or by invoice.
const opsBillingMode = z.enum(["self_serve", "invoiced"]);

export const opsBillingOrganisationModeSetBody = z.strictObject({
  organisationId: uuid,
  mode: opsBillingMode,
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});
export type OpsBillingOrganisationModeSetBody = z.infer<typeof opsBillingOrganisationModeSetBody>;

export type OpsBillingPricesTagBody = z.infer<typeof opsBillingPricesTagBody>;
export type OpsBillingPricesCreateBody = z.infer<typeof opsBillingPricesCreateBody>;
export type OpsBillingPricesChangeBody = z.infer<typeof opsBillingPricesChangeBody>;
export type OpsBillingPricesSyncRecordBody = z.infer<typeof opsBillingPricesSyncRecordBody>;
export type OpsBillingSettingsChangeBody = z.infer<typeof opsBillingSettingsChangeBody>;
export type OpsBillingOrganisationApplyTaxRateBody = z.infer<
  typeof opsBillingOrganisationApplyTaxRateBody
>;

// A recorded price: the newest history row for a key.
export const opsPlanPriceSchema = z.strictObject({
  stripePriceId: z.string(),
  amountMinor: z.number().int(),
  currency: z.literal("AUD"),
  reason: z.enum(["tagged", "created", "changed", "synced"]),
  createdAt: z.string(),
});

export type OpsPlanPrice = z.infer<typeof opsPlanPriceSchema>;

// A row of a key's history. The operator is an opaque ID kept for the record; the page does not show it.
export const OPS_PRICE_HISTORY_LIMIT = 10;

export const opsPlanPriceHistoryEntrySchema = opsPlanPriceSchema.extend({
  operatorUserId: z.string(),
});

export type OpsPlanPriceHistoryEntry = z.infer<typeof opsPlanPriceHistoryEntrySchema>;

export const opsBillingPricesListResponse = z.strictObject({
  prices: z.array(
    z.strictObject({
      priceKey: opsPriceKey,
      lookupKey: z.string().nullable(),
      // Null when the console has no history row for the key (not tagged yet).
      latest: opsPlanPriceSchema.nullable(),
      // The key's last recorded prices, newest first (the first is `latest`).
      history: z.array(opsPlanPriceHistoryEntrySchema).max(OPS_PRICE_HISTORY_LIMIT),
      // Self-serve subscriptions whose recorded Price is not the latest one.
      olderPriceCount: z.number().int(),
      // Self-serve subscriptions whose Price is not known yet (until their next webhook).
      unknownPriceCount: z.number().int(),
    }),
  ),
});

export type OpsBillingPricesListResponse = z.infer<typeof opsBillingPricesListResponse>;

export const OPS_TAG_STATUSES = [
  "tagged",
  "unchanged",
  "no_active_price",
  "no_lookup_key",
  "unsupported_price",
  "price_busy",
  "stripe_failed",
  "stripe_unknown",
] as const;

export const opsBillingPricesTagResponse = z.strictObject({
  results: z.array(z.strictObject({ priceKey: opsPriceKey, status: z.enum(OPS_TAG_STATUSES) })),
});

export const opsBillingPriceWriteResponse = z.strictObject({ price: opsPlanPriceSchema });

// A sync record that found the history already current answers `price: null`.
export const opsBillingPricesSyncRecordResponse = z.strictObject({
  price: opsPlanPriceSchema.nullable(),
});

export const opsBillingPricesSyncResponse = z.strictObject({
  rows: z.array(
    z.strictObject({
      priceKey: opsPriceKey,
      // Null for a plan with no Stripe lookup key; its row has `stripe: null` and `differs: false`.
      lookupKey: z.string().nullable(),
      stripe: z
        .strictObject({
          priceId: z.string(),
          amountMinor: z.number().int().nullable(),
          currency: z.string(),
          tagged: z.boolean(),
          supported: z.boolean(),
        })
        .nullable(),
      latest: opsPlanPriceSchema.nullable(),
      differs: z.boolean(),
    }),
  ),
});

export const opsBillingSettingsGetResponse = z.strictObject({
  settings: z
    .strictObject({
      gstRateBps: z.number().int(),
      pricesIncludeGst: z.boolean(),
      trialDays: z.number().int(),
      graceDays: z.number().int(),
      createdAt: z.string(),
    })
    .nullable(),
});

export const opsBillingSettingsChangeResponse = z.strictObject({ settingsId: z.string() });

export const opsBillingOrganisationGetResponse = z.strictObject({
  organisationId: z.string(),
  state: z.enum(["invoiced", "none", "ok", "retrying", "grace", "read_only"]),
  mode: z.string(),
  planKey: z.string().nullable(),
  quantity: z.number().int().nullable(),
  // The Price of the client's subscription as last applied, and its amount from the console's
  // history (null, shown as "Not recorded", when no history row has that Price).
  stripePriceId: z.string().nullable(),
  priceAmountMinor: z.number().int().nullable(),
  taxRateCurrent: z.boolean(),
  setupFeePaidAt: z.string().nullable(),
  // When the current billing period ends, as last applied from Stripe; null when none is recorded.
  currentPeriodEnd: z.string().nullable(),
});

export type OpsBillingOrganisationGetResponse = z.infer<typeof opsBillingOrganisationGetResponse>;

export const opsBillingOrganisationApplyTaxRateResponse = z.strictObject({
  applied: z.literal(true),
});
export const opsBillingOrganisationSetupFeePaidResponse = z.strictObject({
  setupFeePaid: z.literal(true),
});
export const opsBillingOrganisationModeSetResponse = z.strictObject({
  mode: opsBillingMode,
  state: opsBillingOrganisationGetResponse.shape.state,
});

// The error words the billing routes answer, as `{ "error": word }`. The console maps each to the
// spec's message.
export const OPS_BILLING_ERROR_CODES = [
  "price_busy",
  "price_changed",
  "stripe_ahead",
  "same_amount",
  "recorded_in_stripe_only",
  "stripe_failed",
  "stripe_unknown",
  "not_tagged",
  "no_lookup_key",
  "price_exists",
  "unsupported_price",
  "already_paid",
  "live_subscription",
  "checkout_open",
  "open_change",
  "unchanged",
  "no_active_price",
  "settings_missing",
  "not_linked",
  "not_found",
  "unavailable",
] as const;

export const opsBillingErrorResponse = z.strictObject({ error: z.enum(OPS_BILLING_ERROR_CODES) });
export type OpsBillingErrorCode = (typeof OPS_BILLING_ERROR_CODES)[number];

// Giving in the ops console (Giving spec, "Ops console"). Every write names a ticket and carries
// the operator's fresh passkey, as the billing writes do. No answer carries a donor's detail.
export const OPS_RECEIPT_WORDING_MAX = 2000;

export const opsGivingOptionsBody = passkeyAuthenticateOptionsBody;
export const opsGivingReceiptDefaultGetBody = z.strictObject({});
export const opsGivingReceiptDefaultSetBody = z.strictObject({
  wording: z
    .string()
    .min(1)
    .max(OPS_RECEIPT_WORDING_MAX * 2),
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});
export const opsGivingStripeEmailsOffBody = z.strictObject({
  communityId: uuid,
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

export const OPS_GIVING_ERROR_CODES = ["unavailable", "wording_invalid", "no_account"] as const;
export type OpsGivingErrorCode = (typeof OPS_GIVING_ERROR_CODES)[number];

export type OpsGivingReceiptDefaultResponse = {
  wording: string | null;
  updatedAt: string | null;
};

// Modules per community (spec 2026-12-14-ops-modules). Every write names a ticket and carries the
// operator's fresh passkey, as the billing writes do. Keys are checked for shape here and against
// the catalogue in the route, so an unknown key answers `unknown_key` and not a bad body. No answer
// carries a person's detail: ids, keys and dates only.
const entitlementKeyShape = z.string().max(64).regex(ENTITLEMENT_KEY_PATTERN);
const catalogueKeyShape = z.string().regex(/^[a-z][a-z0-9_]{1,31}$/);

export const opsEntitlementsOptionsBody = passkeyAuthenticateOptionsBody;
export const opsEntitlementsGetBody = z.strictObject({ organisationId: uuid });
export const opsEntitlementsPlanSetBody = z.strictObject({
  organisationId: uuid,
  planKey: catalogueKeyShape,
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});
export const opsEntitlementsAddOnsSetBody = z.strictObject({
  organisationId: uuid,
  addOnKeys: z.array(catalogueKeyShape).max(50),
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});
export const opsEntitlementsExceptionGrantBody = z.strictObject({
  organisationId: uuid,
  entitlementKey: entitlementKeyShape,
  // The last day the exception holds, as a calendar date in Australia/Sydney.
  expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});
export const opsEntitlementsExceptionRevokeBody = z.strictObject({
  organisationId: uuid,
  entitlementKey: entitlementKeyShape,
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});
export const opsEntitlementsAllocationSetBody = z.strictObject({
  organisationId: uuid,
  communityId: uuid,
  entitlementKey: entitlementKeyShape,
  allocated: z.boolean(),
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});
export const opsEntitlementsAllocateAllBody = z.strictObject({
  organisationId: uuid,
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

export const OPS_ENTITLEMENT_ERROR_CODES = [
  "organisation_not_found",
  "community_not_found",
  "unknown_key",
  "not_entitled",
  "unknown_plan",
  "unknown_add_on",
  "expiry_out_of_range",
  "plan_set_by_billing",
  "incomplete",
  "unavailable",
] as const;
export type OpsEntitlementErrorCode = (typeof OPS_ENTITLEMENT_ERROR_CODES)[number];

export const opsEntitlementsGetResponse = z.strictObject({
  organisationId: uuid,
  planKey: z.string().nullable(),
  // True when the organisation pays through Stripe: Stripe billing sets its plan.
  billingSetsPlan: z.boolean(),
  plans: z.array(z.strictObject({ key: z.string() })),
  addOns: z.array(z.strictObject({ key: z.string(), on: z.boolean() })),
  exceptions: z.array(z.strictObject({ key: z.string(), expiresAt: z.string() })),
  entitledKeys: z.array(z.string()),
  communities: z.array(
    z.strictObject({
      id: uuid,
      slug: z.string(),
      name: z.string().nullable(),
      allocated: z.array(z.string()),
      switchedOff: z.array(z.string()),
    }),
  ),
});
export type OpsEntitlementsGetResponse = z.infer<typeof opsEntitlementsGetResponse>;

// A write answers how many communities were told about it, so the console can say what changed.
export type OpsEntitlementsWriteResponse = { saved: true; communities: number };

// Admin sessions (ADR 0034). An operator opens a community's admin from the ops console, with a
// ticket reference and a fresh passkey assertion. The passkey challenge is issued for the
// organisation, community and ticket in the options body, and the start body must repeat them.
export const opsAdminSessionOptionsBody = z.strictObject({
  organisationId: uuid,
  communityId: uuid,
  ticketReference,
});

export const opsAdminSessionStartBody = z.strictObject({
  organisationId: uuid,
  communityId: uuid,
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

export const opsAdminSessionListBody = z.strictObject({});

export const opsAdminSessionEndBody = z.strictObject({ sessionId: uuid });

// The one-time code goes to the admin app in the URL fragment, never in a path or query.
export type OpsAdminSessionStartResponse = { handoffCode: string };
export type OpsAdminSessionListResponse = {
  sessions: {
    sessionId: string;
    organisationId: string;
    communityId: string;
    communityName: string | null;
  }[];
};
export type OpsAdminSessionErrorCode = "community_not_found" | "community_closed" | "incomplete";
