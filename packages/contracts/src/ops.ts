import { z } from "zod";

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
export const opsMeResponse = rolesResponse;

export const directoryCommunitySchema = z.strictObject({
  id: z.string(),
  slug: z.string(),
  // Null for a community created before names existed.
  name: z.string().nullable(),
  typeKey: z.string(),
  typeLabel: z.string(),
  suspended: z.boolean(),
});

export const directoryOrganisationSchema = z.strictObject({
  id: z.string(),
  slug: z.string(),
  name: z.string().nullable(),
  kind: z.string(),
  region: z.string(),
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
  markForSetupCode: z.boolean().optional(),
});

export type OpsSecondFactorResetBody = z.infer<typeof opsSecondFactorResetBody>;

// Support issuance of a single-use set-up code for a marked staff member (spec D16). Follows the
// same options and request structure as the support reset (without `markForSetupCode`), returning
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
    ticketReference,
    assertion: passkeyAuthenticateVerifyBody,
  })
  .refine((body) => "new" in body.organisation === (body.ownerEmail !== undefined), {
    message: "ownerEmail is required for a new organisation and refused for an existing one",
    path: ["ownerEmail"],
  });

export type OpsCommunityCreateBody = z.infer<typeof opsCommunityCreateBody>;

export const opsCommunityCreateResponse = z.strictObject({
  organisationId: uuid,
  communityId: uuid,
  owner: z.enum(["marked", "none"]),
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
// no live self-serve subscription, so there is nothing to compare.
export const opsBillingCollectionSchema = z.strictObject({
  expected: z.enum(["paused", "active"]),
  actual: z.enum(["paused", "active", "unknown"]),
});

export type OpsBillingCollection = z.infer<typeof opsBillingCollectionSchema>;

export const opsOrganisationDetailResponse = z.strictObject({
  id: z.string(),
  slug: z.string(),
  name: z.string().nullable(),
  kind: z.string(),
  region: z.string(),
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
// Stripe collection does not match its communities. It uses the lifecycle options for its passkey.
export const opsOrganisationBillingReconcileBody = z.strictObject({
  organisationId: uuid,
  ticketReference,
  assertion: passkeyAuthenticateVerifyBody,
});

export type OpsOrganisationBillingReconcileBody = z.infer<
  typeof opsOrganisationBillingReconcileBody
>;

export const opsOrganisationBillingReconcileResponse = z.strictObject({
  billing: z.enum(["paused", "resumed", "unchanged", "failed"]),
});

export type OpsOrganisationBillingReconcileResponse = z.infer<
  typeof opsOrganisationBillingReconcileResponse
>;
