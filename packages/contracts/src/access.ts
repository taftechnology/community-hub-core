import { z } from "zod";

const slug = z.string().min(1);
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

const community = z
  .object({
    communitySlug: slug,
  })
  .strict();

export const listGrantsBody = community;
export const bootstrapOwnerBody = community;

export const listUsersBody = z
  .object({
    communitySlug: slug,
  })
  .strict();

export type ListUsersBody = z.infer<typeof listUsersBody>;

// The communities the signed-in user holds a role in. The body is empty on purpose: the route reads
// the user from the session, never from the request, so a body field is refused.
export const listCommunitiesBody = z.object({}).strict();

export type ListCommunitiesBody = z.infer<typeof listCommunitiesBody>;

export const communityListItem = z
  .object({
    id: uuid,
    slug: z.string(),
    label: z.string(),
  })
  .strict();

export type CommunityListItem = z.infer<typeof communityListItem>;

export const listCommunitiesResponse = z
  .object({
    communities: z.array(communityListItem),
  })
  .strict();

export type ListCommunitiesResponse = z.infer<typeof listCommunitiesResponse>;

const userListItem = z
  .object({
    userId: uuid,
    personId: uuid.nullable(),
    name: z
      .object({
        given: z.string(),
        family: z.string(),
      })
      .strict()
      .nullable(),
    email: z.string().nullable(),
    // The sign-in account's own name. Set only for a member with no linked adult contact, and
    // never for a hidden or minor-linked user: the contact's name wins when there is one.
    accountName: z.string().nullable(),
    phone: z.string().nullable(),
    minor: z.boolean(),
    awaitingSetupCode: z.boolean(),
    // A parish app member with no role in the organisation: their role comes by invitation
    // (ADR 0050). False on a row whose details are hidden.
    appOnly: z.boolean(),
    // The latest recorded sign-in anywhere on the platform (ADR 0026, O3). Always null on a row
    // whose details are hidden: no time is read for those users.
    lastSignedInAt: z.string().datetime({ offset: true }).nullable(),
    status: z.enum(["active", "deactivated"]).nullable(),
  })
  .strict();

export const listUsersResponse = z
  .object({
    phoneVisible: z.boolean(),
    users: z.array(userListItem),
  })
  .strict();

export type ListUsersResponse = z.infer<typeof listUsersResponse>;

const grantRoleBody = z
  .object({
    communitySlug: slug,
    userId: uuid,
    roleKey: z.string(),
  })
  .strict();

const grantCustomBody = z
  .object({
    communitySlug: slug,
    userId: uuid,
    customRoleId: uuid,
  })
  .strict();

export const grantBody = z.union([grantRoleBody, grantCustomBody]);

export const revokeGrantBody = z
  .object({
    communitySlug: slug,
    grantId: uuid,
    scope: z.enum(["organisation", "community"]),
  })
  .strict();

const roleName = z.string().trim().min(1).max(100);
const roleDescription = z.string().trim().min(1).max(500);

export const createCustomRoleBody = z
  .object({
    communitySlug: slug,
    key: z.string(),
    name: roleName,
    description: roleDescription,
    permissions: z.array(z.string()),
  })
  .strict();

export const updateCustomRoleBody = z
  .object({
    communitySlug: slug,
    customRoleId: uuid,
    name: roleName,
    description: roleDescription,
    permissions: z.array(z.string()),
  })
  .strict();

export type UpdateCustomRoleBody = z.infer<typeof updateCustomRoleBody>;

export const customRoleView = z
  .object({
    customRoleId: uuid,
    key: z.string(),
    name: z.string().nullable(),
    description: z.string().nullable(),
    permissions: z.array(z.string()),
  })
  .strict();

export type CustomRoleView = z.infer<typeof customRoleView>;

export const deleteCustomRoleBody = z
  .object({
    communitySlug: slug,
    customRoleId: uuid,
  })
  .strict();

export const linkUserBody = z
  .object({
    communitySlug: slug,
    userId: uuid,
    personId: uuid,
  })
  .strict();

export const unlinkUserBody = z
  .object({
    communitySlug: slug,
    userId: uuid,
  })
  .strict();

export const capabilitiesBody = z
  .object({
    communitySlug: slug,
  })
  .strict();

export type CapabilitiesBody = z.infer<typeof capabilitiesBody>;

export const CAPABILITIES_PERMISSIONS = [
  "people.view",
  "people.manage",
  "people.restricted.read",
  "service_times.manage",
  "people.delete",
  "bulletins.manage",
  "groups.manage",
  "groups.export",
  "notices.manage",
  "notices.approve",
  "events.manage",
  "giving.view",
  "giving.manage",
  "giving.refund",
  "giving.export",
  "giving.settings",
  "forms.manage",
  "enquiries.view",
  "enquiries.export",
  "settings.manage",
  "certifications.manage",
  "broadcasts.send",
  "records.manage",
  "volunteers.manage",
  "membership.manage",
  "commerce.manage",
  "people.pastoral_notes",
  "website.manage",
  "website.edit",
] as const;

export const CAPABILITIES_ENTITLEMENTS = [
  "people.directory",
  "people.households",
  "module.engagement",
  "groups.basic",
  "module.giving",
  "module.forms",
  "module.records",
  "module.volunteers",
  "module.membership",
  "module.commerce",
  "website.jellycube",
  "communications.email",
  "communications.push",
] as const;

export type CapabilityPermission = (typeof CAPABILITIES_PERMISSIONS)[number];
export type CapabilityEntitlement = (typeof CAPABILITIES_ENTITLEMENTS)[number];

export const CAPABILITIES_ALLOW_LIST = {
  permissions: CAPABILITIES_PERMISSIONS,
  entitlements: CAPABILITIES_ENTITLEMENTS,
} as const;

export const capabilitiesResponse = z
  .object({
    // The caller's own user id, so the admin can tell which row is theirs (staff two-factor
    // recovery, amendment A5). It is the caller's own data and never another person's.
    userId: uuid,
    permissions: z
      .object({
        "people.view": z.boolean(),
        "people.manage": z.boolean(),
        "people.restricted.read": z.boolean(),
        "service_times.manage": z.boolean(),
        "people.delete": z.boolean(),
        "bulletins.manage": z.boolean(),
        "groups.manage": z.boolean(),
        "groups.export": z.boolean(),
        "notices.manage": z.boolean(),
        "notices.approve": z.boolean(),
        "events.manage": z.boolean(),
        "giving.view": z.boolean(),
        "giving.manage": z.boolean(),
        "giving.refund": z.boolean(),
        "giving.export": z.boolean(),
        "giving.settings": z.boolean(),
        "forms.manage": z.boolean(),
        "enquiries.view": z.boolean(),
        "enquiries.export": z.boolean(),
        "settings.manage": z.boolean(),
        "certifications.manage": z.boolean(),
        "broadcasts.send": z.boolean(),
        "records.manage": z.boolean(),
        "volunteers.manage": z.boolean(),
        "membership.manage": z.boolean(),
        "commerce.manage": z.boolean(),
        "people.pastoral_notes": z.boolean(),
        "website.manage": z.boolean(),
        "website.edit": z.boolean(),
      })
      .strict(),
    entitlements: z
      .object({
        "people.directory": z.boolean(),
        "people.households": z.boolean(),
        "module.engagement": z.boolean(),
        "groups.basic": z.boolean(),
        "module.giving": z.boolean(),
        "module.forms": z.boolean(),
        "module.records": z.boolean(),
        "module.volunteers": z.boolean(),
        "module.membership": z.boolean(),
        "module.commerce": z.boolean(),
        "website.jellycube": z.boolean(),
        "communications.email": z.boolean(),
        "communications.push": z.boolean(),
      })
      .strict(),
    roles: z
      .object({
        communityAdmin: z.boolean(),
        orgOwner: z.boolean(),
        orgAdmin: z.boolean(),
      })
      .strict(),
    // True while an operator has suspended this community (spec D3): staff can look but every
    // write answers 423. The admin shows its suspended banner from this.
    suspended: z.boolean(),
    // True while the service has Help & Support switched on (SUPPORT_REQUESTS_ENABLED). The admin
    // shows the menu item and the screens only while it is true; absent is read as off.
    supportRequests: z.boolean(),
    // Whether the organisation has a plan, an add-on or a running exception. An admin that does not
    // find it treats the client as having a plan.
    hasPlan: z.boolean(),
    // Present only in an admin session (ADR 0034): an operator working in this community. The admin
    // shows its support banner from this. Every permission above is then false except the fixed
    // support set, and every role is false.
    supportSession: z
      .object({ communityName: z.string().min(1).max(200) })
      .strict()
      .optional(),
  })
  .strict();

export type CapabilitiesResponse = z.infer<typeof capabilitiesResponse>;

export const secondFactorResetRequest = z
  .object({
    communitySlug: slug,
    userId: uuid,
  })
  .strict();

export type SecondFactorResetRequest = z.infer<typeof secondFactorResetRequest>;

/** The set-up code of a reset, shown once to the person who reset. */
export const secondFactorResetResponse = z
  .object({
    code: z.string().min(1),
  })
  .strict();

export type SecondFactorResetResponse = z.infer<typeof secondFactorResetResponse>;

export const issueSetupCodeRequest = z
  .object({
    communitySlug: slug,
    userId: uuid,
  })
  .strict();

export type IssueSetupCodeRequest = z.infer<typeof issueSetupCodeRequest>;

export const issueSetupCodeResponse = z
  .object({
    code: z.string().min(1),
  })
  .strict();

export type IssueSetupCodeResponse = z.infer<typeof issueSetupCodeResponse>;

export const memberActionBody = z
  .object({
    communitySlug: slug,
    userId: uuid,
  })
  .strict();

export type MemberActionBody = z.infer<typeof memberActionBody>;

/** Block and Unblock from Contact Details carry `fromApp`: a holder of any role is then refused. */
export const memberStatusBody = z
  .object({
    communitySlug: slug,
    userId: uuid,
    fromApp: z.boolean().optional(),
  })
  .strict();

export type MemberStatusBody = z.infer<typeof memberStatusBody>;

export const appMemberBody = z
  .object({
    communitySlug: slug,
    personId: uuid,
  })
  .strict();

export type AppMemberBody = z.infer<typeof appMemberBody>;

export const appMemberResponse = z
  .object({
    app: z
      .object({
        userId: uuid,
        state: z.enum(["signed_in", "blocked"]),
        // Whether the account has an app passkey, which "Reset app passkey" deletes.
        passkey: z.boolean(),
      })
      .strict()
      .nullable(),
  })
  .strict();

export type AppMemberResponse = z.infer<typeof appMemberResponse>;

export const createInvitationBody = z
  .object({
    communitySlug: slug,
    email: z.string().max(254).email(),
    roleKey: z.string().optional(),
    customRoleId: uuid.optional(),
    personId: uuid.optional(),
  })
  .strict()
  .refine(
    (data) => {
      const hasRoleKey = data.roleKey !== undefined;
      const hasCustomRoleId = data.customRoleId !== undefined;
      const hasPersonId = data.personId !== undefined;
      if (hasRoleKey && hasCustomRoleId) {
        return false;
      }
      return hasRoleKey || hasCustomRoleId || hasPersonId;
    },
    { message: "Must specify a role or contact, and at most one role" },
  );

export type CreateInvitationBody = z.infer<typeof createInvitationBody>;

export const createInvitationResponse = z
  .object({
    invitationId: uuid,
    code: z.string().min(1),
  })
  .strict();

export type CreateInvitationResponse = z.infer<typeof createInvitationResponse>;

export const listInvitationsBody = z
  .object({
    communitySlug: slug,
  })
  .strict();

export type ListInvitationsBody = z.infer<typeof listInvitationsBody>;

const invitationListItem = z
  .object({
    id: uuid,
    email: z.string().nullable(),
    roleKey: z.string().nullable(),
    customRoleId: uuid.nullable(),
    linksContact: z.boolean(),
    expiresAt: z.string(),
    canResend: z.boolean(),
  })
  .strict();

export const listInvitationsResponse = z
  .object({
    invitations: z.array(invitationListItem),
  })
  .strict();

export type ListInvitationsResponse = z.infer<typeof listInvitationsResponse>;

export const invitationActionBody = z
  .object({
    communitySlug: slug,
    invitationId: uuid,
  })
  .strict();

export type InvitationActionBody = z.infer<typeof invitationActionBody>;

export const resendInvitationResponse = z
  .object({
    code: z.string().min(1),
  })
  .strict();

export type ResendInvitationResponse = z.infer<typeof resendInvitationResponse>;

export const acceptInvitationBody = z
  .object({
    token: z.string().max(120),
    code: z.string().min(1).max(64),
  })
  .strict();

export type AcceptInvitationBody = z.infer<typeof acceptInvitationBody>;

export const acceptInvitationResponse = z
  .object({
    communitySlug: slug,
  })
  .strict();

export type AcceptInvitationResponse = z.infer<typeof acceptInvitationResponse>;

export const ACCESS_ERROR_CODES = [
  "user_not_member",
  "wrong_address",
  "invitation_code_invalid",
  "role_not_found",
  "person_not_found",
  "invitation_invalid",
  "invitation_not_found",
  "already_invited",
  "too_many",
  "person_linked",
  "invitation_void",
  "person_minor",
] as const;

export type AccessErrorJsonCode = (typeof ACCESS_ERROR_CODES)[number];

export const accessErrorBody = z
  .object({
    error: z.enum(ACCESS_ERROR_CODES),
  })
  .strict();

export type AccessErrorBody = z.infer<typeof accessErrorBody>;
