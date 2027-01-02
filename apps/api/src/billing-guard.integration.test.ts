import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  bootstrapOwner,
  createCustomRole,
  createInvitation,
  grantRole,
  linkUser,
  setMemberStatus,
} from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  applyProductMigrations,
  newId,
  withAppTransaction,
  withDeletedItemsTransaction,
} from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { createBroadcast } from "@community-hub/communications";
import { createEventsRepository, createNoticesRepository } from "@community-hub/engagement";
import {
  createEnquiriesRepository,
  createFormsRepository,
  createOriginsRepository,
  createRecipientsRepository,
  createSubmissionsRepository,
} from "@community-hub/forms";
import { createCampaignRepository, createSettingsRepository } from "@community-hub/giving";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import {
  createRequest as createSupportRequest,
  rejectingSupportReceiptMail,
} from "@community-hub/support";
import { addMember as addGroupMember, archiveGroup, createGroup } from "@community-hub/groups";
import { rejectingSecondFactorNotice, type OtpMail } from "@community-hub/identity";
import { signInWithTotpInProcess } from "./test-support/second-factor.js";
import { withRequest } from "@community-hub/kernel";
import {
  addMinor,
  createHousehold,
  createPastoralNote,
  createLifeEvent,
  createPerson,
  hideHousehold,
  hideLifeEvent,
  hideMinor,
  hidePerson,
  linkGuardian,
} from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const billingSpy = vi.fn();
vi.mock("@community-hub/billing", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@community-hub/billing")>();
  return {
    ...actual,
    assertWritable: (...args: Parameters<typeof actual.assertWritable>) => {
      billingSpy(...args);
      return actual.assertWritable(...args);
    },
  };
});

import { accessRoutes } from "./access-routes.js";
import { authRoutes } from "./auth-routes.js";
import type { Role } from "./checkout.js";
import { engagementRoutes } from "./engagement-routes.js";
import { eventRoutes } from "./event-routes.js";
import { createEventRsvpPeoplePort } from "./event-rsvp-people.js";
import { givingCampaignRoutes } from "./giving-campaign-routes.js";
import { givingDonationRoutes } from "./giving-donation-routes.js";
import { givingGiftRoutes } from "./giving-gift-routes.js";
import { givingStatementRoutes } from "./giving-statement-routes.js";
import { givingSettingsRoutes } from "./giving-settings-routes.js";
import { broadcastRoutes } from "./broadcast-routes.js";
import { bulletinRoutes } from "./bulletin-routes.js";
import { certificationsRoutes } from "./certifications-routes.js";
import { recordsRoutes } from "./records-routes.js";
import { pastoralNotesRoutes } from "./pastoral-notes-routes.js";
import { createRecordsSealer } from "./records-sealer.js";
import { volunteersRoutes } from "./volunteers-routes.js";
import { membershipsRoutes } from "./memberships-routes.js";
import { shopRoutes } from "./shop-routes.js";
import { createMembershipsSealer } from "./memberships-sealer.js";
import { createVolunteersSealer } from "./volunteers-sealer.js";
import { communityInfoRoutes } from "./community-info-routes.js";
import { mobileHomeRoutes } from "./mobile-home-routes.js";
import { filesRoutes } from "./files-routes.js";
import { enquiriesRoutes } from "./enquiries-routes.js";
import { createFormSealer } from "./forms-sealer.js";
import { formsRoutes } from "./forms-routes.js";
import { entitlementRoutes } from "./entitlement-routes.js";
import { groupsRoutes } from "./groups-routes.js";
import { householdRoutes } from "./household-routes.js";
import { lifeEventRoutes } from "./life-event-routes.js";
import { noticeRoutes } from "./notice-routes.js";
import { peopleRoutes } from "./people-routes.js";
import { supportRoutes } from "./support-routes.js";
import { invitationRoutes } from "./invitation-routes.js";
import { identityInvitationAddresses } from "./invitation-addresses.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { productionRoutes } from "./index.js";
import { startServer } from "./server.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const API_HOSTNAME = "au.api.example.test";
const AUTH_HOSTNAME = "auth.au.example.test";
const PORT = 18472;
const REQUEST_ID = "66666666-6666-4666-8666-666666666666";

const pem = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "../certs/rds-ap-southeast-2-bundle.pem"),
  "utf8",
);

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "identity" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

const NOTICE_ZONE = "Australia/Sydney";
const NOTICE_EDITED_TITLE = "Edited by the guard test";
const EVENT_ZONE = "Australia/Sydney";
const EVENT_EDITED_TITLE = "Edited event by the guard test";

// The community info save route builds the files service after the guard, which is unset here.
const COMMUNITY_INFO_WRITE_ROUTE_KEYS = ["POST /v1/community-info/save"];
// The mobile home write routes build the files service after the guard, which is unset here.
const MOBILE_HOME_WRITE_ROUTE_KEYS = [
  "POST /v1/mobile-home/save",
  "POST /v1/mobile-home/posts/create",
  "POST /v1/mobile-home/posts/update",
  "POST /v1/mobile-home/posts/delete",
];
const FILES_ROUTE_KEYS = ["POST /v1/files/uploads", "POST /v1/files/uploads/complete"];
// The bulletin write routes also call S3 after the guard, so they are exercised up to the guard.
const BULLETIN_WRITE_ROUTE_KEYS = [
  "POST /v1/engagement/bulletins/save",
  "POST /v1/engagement/bulletins/set-status",
  "POST /v1/engagement/bulletins/duplicate",
  "POST /v1/engagement/bulletins/delete",
  "POST /v1/engagement/bulletins/restore",
  "POST /v1/engagement/bulletins/delete-now",
];

// The certification write routes sweep the file store after the guard, so they are exercised up to
// the guard here and end to end in certifications-routes.integration.test.ts.
const CERTIFICATION_WRITE_ROUTE_KEYS = [
  "POST /v1/certifications/status",
  "POST /v1/certifications/attach",
  "POST /v1/certifications/delete",
];

// The records write routes are exercised up to the guard here and end to end in
// records-routes.integration.test.ts.
const RECORDS_WRITE_ROUTE_KEYS = [
  "POST /v1/records/create",
  "POST /v1/records/update",
  "POST /v1/records/delete",
  "POST /v1/records/restore",
  "POST /v1/records/delete-now",
  "POST /v1/records/documents/add",
  "POST /v1/records/documents/remove",
];

// The volunteers write routes are exercised up to the guard here and end to end in
// volunteers-routes.integration.test.ts.
const VOLUNTEERS_WRITE_ROUTE_KEYS = [
  "POST /v1/volunteers/create",
  "POST /v1/volunteers/update",
  "POST /v1/volunteers/status",
  "POST /v1/volunteers/delete",
  "POST /v1/volunteers/restore",
  "POST /v1/volunteers/delete-now",
  "POST /v1/volunteers/identity-checked",
  "POST /v1/volunteers/checks/add",
  "POST /v1/volunteers/checks/remove",
  "POST /v1/volunteers/documents/add",
  "POST /v1/volunteers/documents/remove",
];

// The membership write routes are exercised up to the guard here and end to end in
// memberships-routes.integration.test.ts.
const MEMBERSHIP_WRITE_ROUTE_KEYS = [
  "POST /v1/memberships/create",
  "POST /v1/memberships/update",
  "POST /v1/memberships/renew",
  "POST /v1/memberships/status",
  "POST /v1/memberships/delete",
  "POST /v1/memberships/plans/create",
  "POST /v1/memberships/plans/update",
  "POST /v1/memberships/plans/delete",
  "POST /v1/memberships/emails/remove",
  "POST /v1/memberships/templates/save",
  "POST /v1/memberships/templates/test",
  "POST /v1/memberships/attention/resolve",
  "POST /v1/memberships/attention/remove",
  "POST /v1/memberships/payments/refund",
  "POST /v1/memberships/payments/cancel-repeat",
  "POST /v1/memberships/settings/save",
  "POST /v1/memberships/payments/resend-receipt",
];

// The shop write routes are exercised up to the guard here and end to end in
// shop-routes.integration.test.ts.
const SHOP_WRITE_ROUTE_KEYS = [
  "POST /v1/shop/products/create",
  "POST /v1/shop/products/update",
  "POST /v1/shop/products/delete",
  "POST /v1/shop/categories/create",
  "POST /v1/shop/categories/update",
  "POST /v1/shop/categories/delete",
  "POST /v1/shop/settings/save",
  "POST /v1/shop/orders/status",
  "POST /v1/shop/orders/refund",
  "POST /v1/shop/orders/accept",
  "POST /v1/shop/orders/delete",
  "POST /v1/shop/orders/resend-receipt",
  "POST /v1/shop/orders/alert/save",
];

// The two settings routes below call GivingJar after the guard, and no test here may reach it.
// They are exercised up to the guard; the rest is in giving-settings-routes.integration.test.ts.
const GIVING_PROVIDER_WRITE_ROUTE_KEYS = [
  "POST /v1/giving/settings/onboarding-link",
  "POST /v1/giving/settings/refresh-status",
];

// The donation write routes are refused in read_only before they reach a handler. Their
// handlers spend a fresh second factor or call GivingJar or the mail provider, so they are
// exercised up to the guard here and end to end in giving-donation-routes.integration.test.ts.
const GIVING_DONATION_WRITE_ROUTE_KEYS = [
  "POST /v1/giving/donations/refund",
  "POST /v1/giving/donations/resend-receipt",
  "POST /v1/giving/donations/delete",
  "POST /v1/giving/recurring/cancel",
  "POST /v1/giving/donations/add",
  "POST /v1/giving/donations/link",
  "POST /v1/giving/statement/send",
  "POST /v1/giving/statements/start",
  "POST /v1/giving/statements/stop",
  "POST /v1/giving/statements/settle",
];

function envFor(port: number): ServiceEnv {
  const read = readServiceEnv(
    {
      PORT: String(port),
      PGPORT: "5432",
      AWS_REGION: "ap-southeast-2",
      NODE_ENV: "test",
      COMMUNITY_HUB_ENVIRONMENT: "staging",
      API_HOSTNAME,
      AUTH_HOSTNAME,
      WEBHOOKS_HOSTNAME: "webhooks.au.example.test",
      OPS_HOSTNAME: "ops.au.example.test",
      PGHOST: "127.0.0.1",
      PGDATABASE: "hub_product_only",
      PGUSER_APP: "app",
      PGUSER_IDENTITY: "identity",
      PGUSER_PLATFORM: "platform",
      PGPASSWORD_APP: "pw-app",
      PGPASSWORD_IDENTITY: "pw-identity",
      PGPASSWORD_PLATFORM: "pw-platform",
      ENVELOPE_KEY_ARN: KEY_ARN,
      APP_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:app",
      IDENTITY_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:identity",
      PLATFORM_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:platform",
    },
    pem,
  );
  if (!read.ok) {
    throw new Error("synthetic env");
  }
  return read.env;
}

class MemoryMail implements OtpMail {
  last: { to: string; code: string } | undefined;

  send(input: { to: string; code: string }): Promise<void> {
    this.last = input;
    return Promise.resolve();
  }
}

function post(pathName: string, body: unknown, token?: string): Promise<Response> {
  const headers = new Headers({
    "content-type": "application/json",
    "x-community-hub-hostname": API_HOSTNAME,
  });
  if (token !== undefined) {
    headers.set("authorization", `Bearer ${token}`);
  }
  return fetch(`http://127.0.0.1:${PORT}${pathName}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

type OrgSetup = {
  orgId: string;
  communityId: string;
  slug: string;
  ownerUserId: string;
  token: string;
  now: Date;
};

type Fixture = {
  path: string;
  prepare: (setup: OrgSetup) => Promise<{
    body: Record<string, unknown>;
    count: () => Promise<number>;
  }>;
};

describe("billing guard against a real database", () => {
  const now = new Date("2026-10-19T12:00:00.000Z");
  let runtime: Runtime;
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let mail: MemoryMail;
  let server: Server;
  const userIds: string[] = [];
  let counter = 0;

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  async function signIn(email: string): Promise<{ userId: string; accessToken: string }> {
    const session = await signInWithTotpInProcess(identity, kms, KEY_ARN, email, now);
    // Invitation routes read this session with a wall clock, because identity's
    // invitation functions compare expires_at with the database clock. The token
    // was issued on the suite's fixed clock, so keep it valid for both.
    await identity`
      update identity.sessions
      set access_expires_at = now() + interval '1 day',
        -- Only a staff session may hold one, and its daily limit must not end first.
        absolute_expires_at = case when kind = 'tenant' then now() + interval '1 day' end
      where user_id = ${session.userId}::uuid
    `;
    userIds.push(session.userId);
    return session;
  }

  function token(prefix: string): string {
    counter += 1;
    return `${prefix}_${counter}_${newId().replaceAll("-", "")}`;
  }

  async function createFreshSetup(billingState: "ok" | "read_only"): Promise<OrgSetup> {
    counter += 1;
    const orgId = newId();
    const communityId = newId();
    const slug = `guard${counter}${orgId.slice(-8)}`;
    const planKey = `plan${counter}${orgId.slice(-8)}`;
    const email = `owner${counter}-${orgId.slice(-8)}@example.test`;

    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${slug}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}::uuid, ${orgId}::uuid, ${slug}, 'au')
      `;
    });

    await upsertPlan(platform, {
      key: planKey,
      entitlements: [
        { key: "people.directory", limit: null },
        { key: "people.households", limit: null },
        { key: "groups.basic", limit: null },
        { key: "module.engagement", limit: null },
        { key: "module.giving", limit: null },
        { key: "module.forms", limit: null },
        { key: "module.records", limit: null },
        { key: "module.volunteers", limit: null },
        { key: "module.membership", limit: null },
        { key: "module.commerce", limit: null },
        { key: "mobile.listing", limit: null },
        { key: "communications.email", limit: null },
      ],
    });
    await assignPlan(platform, { organisationId: orgId, planKey, now });

    const cusId = token("cus");
    const subId = token("sub");
    const stripeStatus = billingState === "ok" ? "active" : "canceled";

    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${orgId}::uuid, 'self_serve', ${cusId}, ${subId}, ${stripeStatus})
    `;

    const ownerSession = await signIn(email);
    const ownerUserId = ownerSession.userId;

    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId, communityId }, (tx) =>
        bootstrapOwner(tx, { now, userId: ownerUserId, actorUserId: ownerUserId }),
      ),
    );

    return {
      orgId,
      communityId,
      slug,
      ownerUserId,
      token: ownerSession.accessToken,
      now,
    };
  }

  // One family with one note by the owner. The total counts notes and their versions.
  async function seedPastoralNote(setup: OrgSetup) {
    const scope = { orgId: setup.orgId, communityId: setup.communityId };
    const made = await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, async (tx) => {
        const household = await createHousehold(tx, kms, KEY_ARN, {
          now: setup.now,
          label: null,
          actorUserId: setup.ownerUserId,
        });
        const note = await createPastoralNote(tx, kms, KEY_ARN, {
          householdId: household.householdId,
          body: "A visit.",
          actorUserId: setup.ownerUserId,
          now: setup.now,
        });
        return { householdId: household.householdId, noteId: note.noteId };
      }),
    );
    const total = () =>
      withAppTransaction(app, scope, async (tx) => {
        const rows = await tx<{ n: number }[]>`
          select coalesce(sum(version), 0)::int as n from app.pastoral_notes
        `;
        return rows[0]!.n;
      });
    return { ...made, total };
  }

  async function countGrants(setup: OrgSetup): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ n: number }[]>`
          select count(*)::int as n
          from app.community_role_grants
        `;
        return rows[0]!.n;
      },
    );
  }

  async function countSupportRequests(setup: OrgSetup): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ n: number }[]>`
          select count(*)::int as n
          from app.support_requests
        `;
        return rows[0]!.n;
      },
    );
  }

  async function countSupportMessages(setup: OrgSetup): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ n: number }[]>`
          select count(*)::int as n
          from app.support_request_messages
        `;
        return rows[0]!.n;
      },
    );
  }

  async function countClosedSupportRequests(setup: OrgSetup): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ n: number }[]>`
          select count(*)::int as n
          from app.support_requests
          where status = 'closed'
        `;
        return rows[0]!.n;
      },
    );
  }

  // A request the owner sent earlier, written through the repository so it exists in every state.
  async function ownerSupportRequest(setup: OrgSetup): Promise<string> {
    const created = await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: setup.orgId, communityId: setup.communityId }, (tx) =>
        createSupportRequest(
          tx,
          {
            orgId: setup.orgId,
            communityId: setup.communityId,
            userId: setup.ownerUserId,
            kms,
            keyArn: KEY_ARN,
            now: setup.now,
          },
          { category: "question", subject: "An earlier question", message: "Sent earlier." },
        ),
      ),
    );
    return created.id;
  }

  async function suspendCommunity(setup: OrgSetup): Promise<void> {
    await platform`
      update platform.communities
      set suspended_at = now(), suspended_reason = 'other'
      where id = ${setup.communityId}::uuid
    `;
  }

  // A second community in the same organisation, which the first one's owner reaches through the
  // organisation-level grant.
  async function addSecondCommunity(
    setup: OrgSetup,
  ): Promise<{ communityId: string; slug: string }> {
    const communityId = newId();
    const slug = `${setup.slug}b`;
    await platform`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}::uuid, ${setup.orgId}::uuid, ${slug}, 'au')
    `;
    return { communityId, slug };
  }

  async function countCustomRoles(setup: OrgSetup): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ n: number }[]>`
          select count(*)::int as n
          from app.custom_roles
        `;
        return rows[0]!.n;
      },
    );
  }

  async function countInvitations(setup: OrgSetup): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ n: number }[]>`
          select count(*)::int as n
          from app.invitations
        `;
        return rows[0]!.n;
      },
    );
  }

  async function invitationResendCount(setup: OrgSetup, invitationId: string): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ resend_count: number }[]>`
          select resend_count
          from app.invitations
          where id = ${invitationId}::uuid
        `;
        return rows[0]?.resend_count ?? 0;
      },
    );
  }

  async function countPendingInvitations(setup: OrgSetup): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ n: number }[]>`
          select count(*)::int as n
          from app.invitations
          where status = 'pending'
        `;
        return rows[0]!.n;
      },
    );
  }

  async function countUserLinks(setup: OrgSetup): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ n: number }[]>`
          select count(*)::int as n
          from app.user_links
        `;
        return rows[0]!.n;
      },
    );
  }

  async function countToggles(setup: OrgSetup): Promise<number> {
    const rows = await platform<{ n: number }[]>`
      select count(*)::int as n
      from platform.community_toggles
      where community_id = ${setup.communityId}::uuid
    `;
    return rows[0]!.n;
  }

  async function countPersons(setup: OrgSetup): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ n: number }[]>`
          select count(*)::int as n
          from app.persons
        `;
        return rows[0]!.n;
      },
    );
  }

  async function personVersion(setup: OrgSetup, personId: string): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ version: number }[]>`
          select version
          from app.persons
          where id = ${personId}::uuid
        `;
        return rows[0]?.version ?? 0;
      },
    );
  }

  async function countHouseholds(setup: OrgSetup): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ n: number }[]>`
          select count(*)::int as n
          from app.households
        `;
        return rows[0]!.n;
      },
    );
  }

  async function countHiddenPersons(setup: OrgSetup): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ n: number }[]>`
          select count(*)::int as n
          from app.persons
          where deleted_at is not null
        `;
        return rows[0]!.n;
      },
    );
  }

  async function householdVersion(setup: OrgSetup, householdId: string): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ version: number }[]>`
          select version
          from app.households
          where id = ${householdId}::uuid
        `;
        return rows[0]?.version ?? 0;
      },
    );
  }

  async function countGuardianLinks(setup: OrgSetup): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ n: number }[]>`
          select count(*)::int as n
          from app.guardian_links
        `;
        return rows[0]!.n;
      },
    );
  }

  async function countLifeEvents(setup: OrgSetup): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ n: number }[]>`
          select count(*)::int as n
          from app.life_events
        `;
        return rows[0]!.n;
      },
    );
  }

  async function countHiddenLifeEvents(setup: OrgSetup): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ n: number }[]>`
          select count(*)::int as n from app.life_events where deleted_at is not null
        `;
        return rows[0]!.n;
      },
    );
  }

  async function lifeEventVersion(setup: OrgSetup, eventId: string): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ version: number }[]>`
          select version
          from app.life_events
          where id = ${eventId}::uuid
        `;
        return rows[0]?.version ?? 0;
      },
    );
  }

  async function countServiceTimes(setup: OrgSetup): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ n: number }[]>`
          select count(*)::int as n
          from app.service_times
        `;
        return rows[0]!.n;
      },
    );
  }

  // A number that changes when the named group write lands.
  async function groupMeasure(
    setup: OrgSetup,
    measure: "groups" | "active" | "archived" | "members" | "leaders" | "description",
  ): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ n: number }[]>`
          select case ${measure}::text
            when 'groups' then (select count(*) from app.groups)
            when 'active' then (select count(*) from app.groups where status = 'active')
            when 'archived' then (select count(*) from app.groups where status = 'archived')
            when 'members' then (select count(*) from app.group_members)
            when 'leaders' then (select count(*) from app.group_members where role = 'leader')
            else (select coalesce(sum(length(description)), 0) from app.groups)
          end::int as n
        `;
        return rows[0]!.n;
      },
    );
  }

  // A group, and optionally an adult in it or an adult who is not, for the group write routes.
  async function seedGroup(
    setup: OrgSetup,
    options: { archived?: boolean; member?: "in" | "out" } = {},
  ): Promise<{ groupId: string; updatedAt: string; personId: string | null }> {
    return withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(
        app,
        { orgId: setup.orgId, communityId: setup.communityId },
        async (tx) => {
          const group = await createGroup(tx, {
            name: `Guard Group ${newId().slice(-8)}`,
            kind: "group",
            now: setup.now,
            actorUserId: setup.ownerUserId,
          });
          let personId: string | null = null;
          if (options.member !== undefined) {
            const person = await createPerson(tx, kms, KEY_ARN, {
              now: setup.now,
              declaredAdult: true,
              householdId: null,
              dateOfBirth: "1985-05-05",
              givenName: "GuardGroupMember",
              familyName: "Synthetic",
              email: null,
              phone: null,
              actorUserId: setup.ownerUserId,
            });
            personId = person.personId;
            if (options.member === "in") {
              await addGroupMember(tx, kms, KEY_ARN, {
                groupId: group.id,
                personId,
                now: setup.now,
                actorUserId: setup.ownerUserId,
                childView: "presence",
              });
            }
          }
          if (options.archived === true) {
            await archiveGroup(tx, group.id, { now: setup.now, actorUserId: setup.ownerUserId });
          }
          return { groupId: group.id, updatedAt: group.updatedAt.toISOString(), personId };
        },
      ),
    );
  }

  // A number that changes when the named notice write lands.
  async function noticeMeasure(
    setup: OrgSetup,
    measure: "notices" | "approved" | "rejected" | "pinned" | "edited" | "stored",
  ): Promise<number> {
    // "stored" counts deleted notices too.
    const within = measure === "stored" ? withDeletedItemsTransaction : withAppTransaction;
    return within(app, { orgId: setup.orgId, communityId: setup.communityId }, async (tx) => {
      const rows = await tx<{ n: number }[]>`
          select case ${measure}::text
            when 'notices' then (select count(*) from app.notices)
            when 'stored' then (select count(*) from app.notices)
            when 'approved' then (select count(*) from app.notices where approval_status = 'approved')
            when 'rejected' then (select count(*) from app.notices where approval_status = 'rejected')
            when 'pinned' then (select count(*) from app.notices where pinned_at is not null)
            else (select count(*) from app.notices where title = ${NOTICE_EDITED_TITLE})
          end::int as n
        `;
      return rows[0]!.n;
    });
  }

  // A synthetic notice written through the repository: Pending (as a user who cannot approve
  // would leave it), or Approved, and optionally pinned.
  const CAMPAIGN_EDITED_TITLE = "Edited by the guard test";

  async function broadcastCount(setup: OrgSetup): Promise<number> {
    const rows = await withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      (tx) =>
        tx<{ n: number }[]>`
          select count(*)::int as n from app.broadcasts where deleted_at is null
        `,
    );
    return rows[0]?.n ?? 0;
  }

  async function seedBroadcast(setup: OrgSetup): Promise<string> {
    const scope = { orgId: setup.orgId, communityId: setup.communityId };
    const made = await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, (tx) =>
        createBroadcast(
          tx,
          { ...scope, userId: setup.ownerUserId, kms, keyArn: KEY_ARN, now },
          // Scheduled far enough ahead that no sender in another test file claims it.
          {
            clientKey: newId(),
            subject: "Guard broadcast",
            body: "Guard broadcast body",
            scheduledAt: new Date(now.getTime() + 300 * 24 * 60 * 60_000),
          },
        ),
      ),
    );
    return made.id;
  }

  function campaignInput(title: string) {
    return {
      title,
      description: "Synthetic appeal",
      status: "active" as const,
      goalCents: 100_000,
      startDate: null,
      endDate: null,
      presetAmountsCents: [2500, 5000],
      allowRecurring: false,
      showGoal: true,
      showRaised: false,
      splits: [{ name: "Tiles", description: null, iconFileId: null }],
    };
  }

  async function seedCampaign(setup: OrgSetup): Promise<{ id: string; updatedAt: string }> {
    const repo = createCampaignRepository({ sql: app, now: () => setup.now });
    const scope = { orgId: setup.orgId, communityId: setup.communityId };
    const made = await withRequest({ requestId: REQUEST_ID }, () =>
      repo.create(
        scope,
        campaignInput(`Guard Campaign ${newId().slice(-8).replace(/[0-9]/g, "x")}`),
        {
          userId: setup.ownerUserId,
        },
      ),
    );
    return { id: made.id, updatedAt: made.updatedAt.toISOString() };
  }

  async function campaignMeasure(setup: OrgSetup, edited = false): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = edited
          ? await tx<{ n: number }[]>`
              select count(*)::int as n from app.giving_campaigns
              where title = ${CAMPAIGN_EDITED_TITLE} and deleted_at is null`
          : await tx<{ n: number }[]>`
              select count(*)::int as n from app.giving_campaigns where deleted_at is null`;
        return rows[0]?.n ?? 0;
      },
    );
  }

  async function settingsMeasure(setup: OrgSetup): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ n: number }[]>`
          select count(*)::int as n from app.giving_settings where receipt_prefix = 'GD'`;
        return rows[0]?.n ?? 0;
      },
    );
  }

  async function seedNotice(
    setup: OrgSetup,
    options: { approved?: boolean; pinned?: boolean } = {},
  ): Promise<{ id: string; updatedAt: string }> {
    const repo = createNoticesRepository({ sql: app, now: () => setup.now });
    const scope = { orgId: setup.orgId, communityId: setup.communityId };
    const made = await withRequest({ requestId: REQUEST_ID }, () =>
      repo.create(
        scope,
        {
          title: `Guard Notice ${newId().slice(-8)}`,
          html: "<p>Synthetic notice</p>",
          category: "general",
          priority: "medium",
          publishDate: "2026-10-19",
          isActive: true,
          timeZone: NOTICE_ZONE,
        },
        { userId: setup.ownerUserId, canApprove: options.approved === true },
      ),
    );
    if (options.pinned === true) {
      await withRequest({ requestId: REQUEST_ID }, () =>
        repo.pin(scope, { id: made.id, timeZone: NOTICE_ZONE }),
      );
    }
    return { id: made.id, updatedAt: made.updatedAt.toISOString() };
  }

  async function seedDeletedNotice(setup: OrgSetup): Promise<string> {
    const { id } = await seedNotice(setup);
    const repo = createNoticesRepository({ sql: app, now: () => setup.now });
    await withRequest({ requestId: REQUEST_ID }, () =>
      repo.deleteMany({ orgId: setup.orgId, communityId: setup.communityId }, [id], undefined, {
        actorUserId: setup.ownerUserId,
      }),
    );
    return id;
  }

  // A number that changes when the named event or RSVP write lands.
  async function eventMeasure(
    setup: OrgSetup,
    measure: "events" | "drafts" | "edited" | "rsvps" | "stored",
  ): Promise<number> {
    // "stored" counts deleted events too.
    const within = measure === "stored" ? withDeletedItemsTransaction : withAppTransaction;
    return within(app, { orgId: setup.orgId, communityId: setup.communityId }, async (tx) => {
      const rows = await tx<{ n: number }[]>`
          select case ${measure}::text
            when 'events' then (select count(*) from app.events)
            when 'stored' then (select count(*) from app.events)
            when 'drafts' then (select count(*) from app.events where status = 'draft')
            when 'rsvps' then (select count(*) from app.event_rsvps)
            else (select count(*) from app.events where title = ${EVENT_EDITED_TITLE})
          end::int as n
        `;
      return rows[0]!.n;
    });
  }

  async function seedDeletedEvent(setup: OrgSetup): Promise<string> {
    const { id } = await seedEvent(setup);
    const repo = createEventsRepository({
      sql: app,
      people: createEventRsvpPeoplePort({ kms, keyArn: KEY_ARN }),
      now: () => setup.now,
    });
    await withRequest({ requestId: REQUEST_ID }, () =>
      repo.delete(
        { orgId: setup.orgId, communityId: setup.communityId },
        { id, actorUserId: setup.ownerUserId },
      ),
    );
    return id;
  }

  async function seedEvent(
    setup: OrgSetup,
    options: { publish?: boolean; withPerson?: boolean; withRsvp?: boolean } = {},
  ): Promise<{ id: string; updatedAt: string; personId?: string; rsvpId?: string }> {
    const repo = createEventsRepository({
      sql: app,
      people: createEventRsvpPeoplePort({ kms, keyArn: KEY_ARN }),
      now: () => setup.now,
    });
    const scope = { orgId: setup.orgId, communityId: setup.communityId };
    const made = await withRequest({ requestId: REQUEST_ID }, () =>
      repo.create(
        scope,
        options.publish === true
          ? {
              title: `Guard Event ${newId().slice(-8)}`,
              description: "Synthetic guard event",
              categories: ["Social"],
              startDate: "2026-10-20",
              startTime: "10:00",
              endDate: "2026-10-20",
              endTime: "12:00",
              locationType: "physical",
              address: "12 Church St",
              city: "Sydney",
              state: "NSW",
              postcode: "2000",
              action: "publish",
              timeZone: EVENT_ZONE,
            }
          : {
              title: `Guard Event ${newId().slice(-8)}`,
              action: "draft",
              timeZone: EVENT_ZONE,
            },
        { actorUserId: setup.ownerUserId },
      ),
    );
    let personId: string | undefined;
    let rsvpId: string | undefined;
    if (options.withPerson === true || options.withRsvp === true) {
      const person = await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, (tx) =>
          createPerson(tx, kms, KEY_ARN, {
            now: setup.now,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Guard",
            familyName: "EventAdult",
            email: null,
            phone: null,
            actorUserId: setup.ownerUserId,
          }),
        ),
      );
      personId = person.personId;
      if (options.withRsvp === true) {
        const added = await withRequest({ requestId: REQUEST_ID }, () =>
          repo.addRsvp(
            scope,
            { eventId: made.id, personId: person.personId, status: "attending" },
            { actorUserId: setup.ownerUserId },
          ),
        );
        rsvpId = added.id;
      }
    }
    return {
      id: made.id,
      updatedAt: made.updatedAt.toISOString(),
      ...(personId === undefined ? {} : { personId }),
      ...(rsvpId === undefined ? {} : { rsvpId }),
    };
  }

  const FORMS_EDITED_TITLE = "Guard Form Edited";
  const GUARD_FIELD_KEY = "00000000-0000-4000-8000-0000000000a1";
  const guardDefinition = {
    fields: [{ key: GUARD_FIELD_KEY, type: "text", label: "Subject" }],
    confirmationMessage: "Thank you.",
  };

  // A number that changes when the named forms write lands.
  async function formsMeasure(
    setup: OrgSetup,
    measure: "forms" | "published" | "inactive" | "edited" | "origins" | "deleted",
  ): Promise<number> {
    // A deleted form is seen only inside the Deleted list's own transaction.
    const inside = measure === "deleted" ? withDeletedItemsTransaction : withAppTransaction;
    return inside(app, { orgId: setup.orgId, communityId: setup.communityId }, async (tx) => {
      const rows = await tx<{ n: number }[]>`
          select case ${measure}::text
            when 'forms' then (select count(*) from app.forms)
            when 'deleted' then (select count(*) from app.forms where deleted_at is not null)
            when 'published' then (select count(*) from app.form_versions where state = 'published')
            when 'inactive' then (select count(*) from app.forms where status = 'inactive')
            when 'origins' then (select count(*) from app.public_site_origins)
            else (select count(*) from app.forms where title = ${FORMS_EDITED_TITLE})
          end::int as n
        `;
      return rows[0]!.n;
    });
  }

  /** A form in the Deleted list. */
  async function seedDeletedForm(setup: OrgSetup): Promise<string> {
    const made = await seedForm(setup);
    const repo = createFormsRepository({ sql: app, clock: { now: () => setup.now } });
    const scope = { orgId: setup.orgId, communityId: setup.communityId };
    await withRequest({ requestId: REQUEST_ID }, () =>
      repo.deleteForm(scope, { formId: made.id, actorUserId: setup.ownerUserId }),
    );
    return made.id;
  }

  async function seedForm(
    setup: OrgSetup,
    options: { publish?: boolean } = {},
  ): Promise<{ id: string; rowVersion: number }> {
    const repo = createFormsRepository({ sql: app, clock: { now: () => setup.now } });
    const scope = { orgId: setup.orgId, communityId: setup.communityId };
    const made = await withRequest({ requestId: REQUEST_ID }, () =>
      repo.createForm(scope, {
        actorUserId: setup.ownerUserId,
        title: `Guard Form ${newId().slice(-8)}`,
        definition: guardDefinition,
      }),
    );
    if (options.publish !== true) {
      return { id: made.id, rowVersion: made.rowVersion };
    }
    const published = await withRequest({ requestId: REQUEST_ID }, () =>
      repo.publish(scope, { formId: made.id, expectedRowVersion: made.rowVersion }),
    );
    return { id: published.id, rowVersion: published.rowVersion };
  }

  // An adult submission with opaque bytes: the delete route never opens it.
  async function seedSubmission(setup: OrgSetup): Promise<string> {
    const form = await seedForm(setup, { publish: true });
    const submissionId = newId();
    await withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        await tx`
          insert into app.form_submissions (
            org_id, community_id, id, form_id, version_id, reference, token, is_minor,
            submitted_at, answers
          )
          select current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
                 ${submissionId}::uuid, ${form.id}::uuid, v.id, ${`20261215-${newId()
                   .slice(-6)
                   .toUpperCase()
                   .replace(/[01OI]/g, "2")}`},
                 ${newId()}::uuid, false, ${setup.now}, ${Buffer.from([1, 2, 3])}
          from app.form_versions v
          where v.form_id = ${form.id}::uuid and v.state = 'published'
        `;
      },
    );
    return submissionId;
  }

  async function submissionCount(setup: OrgSetup): Promise<number> {
    return withAppTransaction(
      app,
      { orgId: setup.orgId, communityId: setup.communityId },
      async (tx) => {
        const rows = await tx<{ n: number }[]>`
          select count(*)::int as n from app.form_submissions
        `;
        return rows[0]!.n;
      },
    );
  }

  // A family with a guardian and a child, and a second family with its own adult, for the four child
  // routes (family records: children). The child is the only person the write changes.
  async function seedChildFamily(setup: OrgSetup): Promise<{
    childId: string;
    targetHouseholdId: string;
    targetGuardianId: string;
  }> {
    let out!: { childId: string; targetHouseholdId: string; targetGuardianId: string };
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(
        app,
        { orgId: setup.orgId, communityId: setup.communityId },
        async (tx) => {
          const home = await createHousehold(tx, kms, KEY_ARN, {
            now: setup.now,
            label: "Household Dependants",
            actorUserId: setup.ownerUserId,
          });
          const other = await createHousehold(tx, kms, KEY_ARN, {
            now: setup.now,
            label: "Household Other",
            actorUserId: setup.ownerUserId,
          });
          const guardian = await createPerson(tx, kms, KEY_ARN, {
            now: setup.now,
            declaredAdult: true,
            householdId: home.householdId,
            dateOfBirth: null,
            givenName: "Guardian",
            familyName: "Adult",
            email: null,
            phone: null,
            actorUserId: setup.ownerUserId,
          });
          const targetGuardian = await createPerson(tx, kms, KEY_ARN, {
            now: setup.now,
            declaredAdult: true,
            householdId: other.householdId,
            dateOfBirth: null,
            givenName: "Other",
            familyName: "Adult",
            email: null,
            phone: null,
            actorUserId: setup.ownerUserId,
          });
          const child = await addMinor(tx, kms, KEY_ARN, {
            now: setup.now,
            householdId: home.householdId,
            givenName: "Minor",
            familyName: "Child",
            dateOfBirth: "2015-05-10",
            guardianId: guardian.personId,
            actorUserId: setup.ownerUserId,
          });
          out = {
            childId: child.personId,
            targetHouseholdId: other.householdId,
            targetGuardianId: targetGuardian.personId,
          };
        },
      ),
    );
    return out;
  }

  const fixtureMap = new Map<string, Fixture>([
    [
      "POST /v1/enquiries/delete",
      {
        path: "/v1/enquiries/delete",
        prepare: async (setup) => ({
          body: { communitySlug: setup.slug, submissionId: await seedSubmission(setup) },
          count: () => submissionCount(setup),
        }),
      },
    ],
    [
      "POST /v1/forms/create",
      {
        path: "/v1/forms/create",
        prepare: async (setup) => ({
          body: {
            communitySlug: setup.slug,
            title: `Guard Form ${newId().slice(-8)}`,
            definition: guardDefinition,
          },
          count: () => formsMeasure(setup, "forms"),
        }),
      },
    ],
    [
      "POST /v1/forms/save-draft",
      {
        path: "/v1/forms/save-draft",
        prepare: async (setup) => {
          const seeded = await seedForm(setup);
          return {
            body: {
              communitySlug: setup.slug,
              formId: seeded.id,
              expectedRowVersion: seeded.rowVersion,
              title: FORMS_EDITED_TITLE,
              definition: guardDefinition,
            },
            count: () => formsMeasure(setup, "edited"),
          };
        },
      },
    ],
    [
      "POST /v1/forms/publish",
      {
        path: "/v1/forms/publish",
        prepare: async (setup) => {
          const seeded = await seedForm(setup);
          return {
            body: {
              communitySlug: setup.slug,
              formId: seeded.id,
              expectedRowVersion: seeded.rowVersion,
            },
            count: () => formsMeasure(setup, "published"),
          };
        },
      },
    ],
    [
      "POST /v1/forms/set-status",
      {
        path: "/v1/forms/set-status",
        prepare: async (setup) => {
          const seeded = await seedForm(setup, { publish: true });
          return {
            body: { communitySlug: setup.slug, formId: seeded.id, action: "deactivate" },
            count: () => formsMeasure(setup, "inactive"),
          };
        },
      },
    ],
    [
      "POST /v1/forms/duplicate",
      {
        path: "/v1/forms/duplicate",
        prepare: async (setup) => {
          const seeded = await seedForm(setup);
          return {
            body: { communitySlug: setup.slug, formId: seeded.id },
            count: () => formsMeasure(setup, "forms"),
          };
        },
      },
    ],
    [
      "POST /v1/forms/delete",
      {
        path: "/v1/forms/delete",
        prepare: async (setup) => {
          const seeded = await seedForm(setup);
          return {
            body: { communitySlug: setup.slug, formId: seeded.id },
            count: () => formsMeasure(setup, "forms"),
          };
        },
      },
    ],
    [
      "POST /v1/forms/restore",
      {
        path: "/v1/forms/restore",
        prepare: async (setup) => {
          const id = await seedDeletedForm(setup);
          return {
            body: { communitySlug: setup.slug, id },
            count: () => formsMeasure(setup, "forms"),
          };
        },
      },
    ],
    [
      "POST /v1/forms/delete-now",
      {
        path: "/v1/forms/delete-now",
        prepare: async (setup) => {
          const id = await seedDeletedForm(setup);
          return {
            body: { communitySlug: setup.slug, id },
            count: () => formsMeasure(setup, "deleted"),
          };
        },
      },
    ],
    [
      "POST /v1/forms/origins/save",
      {
        path: "/v1/forms/origins/save",
        prepare: async (setup) => ({
          body: { communitySlug: setup.slug, origins: ["https://guard.example.org"] },
          count: () => formsMeasure(setup, "origins"),
        }),
      },
    ],
    [
      "POST /v1/forms/install-ready-made",
      {
        path: "/v1/forms/install-ready-made",
        prepare: async (setup) => ({
          body: { communitySlug: setup.slug },
          count: () => formsMeasure(setup, "forms"),
        }),
      },
    ],
    [
      "POST /v1/access/grants",
      {
        path: "/v1/access/grants",
        prepare: async (setup) => {
          const subjectUserId = newId();
          await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(app, { orgId: setup.orgId, communityId: setup.communityId }, (tx) =>
              addMember(tx, subjectUserId),
            ),
          );
          return {
            body: {
              communitySlug: setup.slug,
              userId: subjectUserId,
              roleKey: "member",
            },
            count: () => countGrants(setup),
          };
        },
      },
    ],
    [
      "POST /v1/access/grants/revoke",
      {
        path: "/v1/access/grants/revoke",
        prepare: async (setup) => {
          const subjectUserId = newId();
          const grant = await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(
              app,
              { orgId: setup.orgId, communityId: setup.communityId },
              async (tx) => {
                await addMember(tx, subjectUserId);
                return grantRole(tx, {
                  now: setup.now,
                  userId: subjectUserId,
                  roleKey: "member",
                  customRoleId: null,
                  actorUserId: setup.ownerUserId,
                });
              },
            ),
          );
          return {
            body: {
              communitySlug: setup.slug,
              grantId: grant.grantId,
              scope: "community",
            },
            count: () => countGrants(setup),
          };
        },
      },
    ],
    [
      "POST /v1/access/custom-roles",
      {
        path: "/v1/access/custom-roles",
        prepare: async (setup) => {
          counter += 1;
          const key = `cr_${counter}_${newId().replaceAll("-", "").slice(-8)}`;
          return {
            body: {
              communitySlug: setup.slug,
              key,
              name: `Role ${counter}`,
              description: `Role ${counter} description`,
              permissions: ["access.roles.view"],
            },
            count: () => countCustomRoles(setup),
          };
        },
      },
    ],
    [
      "POST /v1/access/custom-roles/update",
      {
        path: "/v1/access/custom-roles/update",
        prepare: async (setup) => {
          counter += 1;
          const key = `cru_${counter}_${newId().replaceAll("-", "").slice(-8)}`;
          const role = await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(app, { orgId: setup.orgId, communityId: setup.communityId }, (tx) =>
              createCustomRole(tx, {
                now: setup.now,
                key,
                name: `Update Target ${counter}`,
                description: `Update target ${counter} description`,
                permissions: ["access.roles.view"],
                actorUserId: setup.ownerUserId,
              }),
            ),
          );
          return {
            body: {
              communitySlug: setup.slug,
              customRoleId: role.customRoleId,
              name: `Updated Role ${counter}`,
              description: `Updated description ${counter}`,
              permissions: ["access.roles.view", "people.view"],
            },
            count: () =>
              withAppTransaction(
                app,
                { orgId: setup.orgId, communityId: setup.communityId },
                async (tx) => {
                  const rows = await tx<{ n: number }[]>`
                  select count(*)::int as n
                  from app.custom_role_permissions
                  where custom_role_id = ${role.customRoleId}::uuid
                `;
                  return rows[0]?.n ?? 0;
                },
              ),
          };
        },
      },
    ],
    [
      "POST /v1/access/custom-roles/delete",
      {
        path: "/v1/access/custom-roles/delete",
        prepare: async (setup) => {
          counter += 1;
          const key = `crd_${counter}_${newId().replaceAll("-", "").slice(-8)}`;
          const role = await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(app, { orgId: setup.orgId, communityId: setup.communityId }, (tx) =>
              createCustomRole(tx, {
                now: setup.now,
                key,
                name: `Delete Target ${counter}`,
                description: `Delete target ${counter} description`,
                permissions: ["access.roles.view"],
                actorUserId: setup.ownerUserId,
              }),
            ),
          );
          return {
            body: {
              communitySlug: setup.slug,
              customRoleId: role.customRoleId,
            },
            count: () => countCustomRoles(setup),
          };
        },
      },
    ],
    [
      "POST /v1/access/user-links",
      {
        path: "/v1/access/user-links",
        prepare: async (setup) => {
          const linkUserId = newId();
          const linkPersonId = newId();
          await withAppTransaction(
            app,
            { orgId: setup.orgId, communityId: setup.communityId },
            async (tx) => {
              await addMember(tx, linkUserId);
              await tx`
                insert into app.persons (id, org_id, community_id, is_minor, age_basis, given_name, family_name)
                values (
                  ${linkPersonId}::uuid,
                  current_setting('app.org_id')::uuid,
                  current_setting('app.community_id')::uuid,
                  false,
                  'declared_adult',
                  'Test',
                  'User'
                )
              `;
            },
          );
          return {
            body: {
              communitySlug: setup.slug,
              userId: linkUserId,
              personId: linkPersonId,
            },
            count: () => countUserLinks(setup),
          };
        },
      },
    ],
    [
      "POST /v1/access/user-links/delete",
      {
        path: "/v1/access/user-links/delete",
        prepare: async (setup) => {
          const unlinkUserId = newId();
          const unlinkPersonId = newId();
          await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(
              app,
              { orgId: setup.orgId, communityId: setup.communityId },
              async (tx) => {
                await addMember(tx, unlinkUserId);
                await tx`
                  insert into app.persons (id, org_id, community_id, is_minor, age_basis, given_name, family_name)
                  values (
                    ${unlinkPersonId}::uuid,
                    current_setting('app.org_id')::uuid,
                    current_setting('app.community_id')::uuid,
                    false,
                    'declared_adult',
                    'Test',
                    'User'
                  )
                `;
                await linkUser(tx, {
                  now: setup.now,
                  userId: unlinkUserId,
                  personId: unlinkPersonId,
                  actorUserId: setup.ownerUserId,
                });
              },
            ),
          );
          return {
            body: {
              communitySlug: setup.slug,
              userId: unlinkUserId,
            },
            count: () => countUserLinks(setup),
          };
        },
      },
    ],
    [
      "POST /v1/access/members/reactivate",
      {
        path: "/v1/access/members/reactivate",
        prepare: async (setup) => {
          const targetUserId = newId();
          await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(
              app,
              { orgId: setup.orgId, communityId: setup.communityId },
              async (tx) => {
                await addMember(tx, targetUserId);
                await setMemberStatus(tx, {
                  now: setup.now,
                  userId: targetUserId,
                  status: "deactivated",
                  actorUserId: setup.ownerUserId,
                });
              },
            ),
          );
          return {
            body: {
              communitySlug: setup.slug,
              userId: targetUserId,
            },
            count: () =>
              withAppTransaction(
                app,
                { orgId: setup.orgId, communityId: setup.communityId },
                async (tx) => {
                  const rows = await tx<{ n: number }[]>`
                    select count(*)::int as n
                    from app.organisation_members
                    where status = 'active'
                  `;
                  return rows[0]!.n;
                },
              ),
          };
        },
      },
    ],
    [
      "POST /v1/access/members/app-passkey/reset",
      {
        path: "/v1/access/members/app-passkey/reset",
        prepare: async (setup) => {
          const targetUserId = newId();
          await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(
              app,
              { orgId: setup.orgId, communityId: setup.communityId },
              async (tx) => {
                await addMember(tx, targetUserId);
              },
            ),
          );
          // Only sign-in writes `source`, so the test sets it as the owner of the table.
          const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
          try {
            await direct`
              update app.organisation_members set source = 'mobile_app'
              where user_id = ${targetUserId}::uuid
            `;
          } finally {
            await direct.end({ timeout: 1 });
          }
          await identity`
            insert into identity.users (id, region, email, email_bidx)
            values (${targetUserId}, 'au', ${Buffer.from(newId())}, ${Buffer.from(newId())})
          `;
          await identity`
            insert into identity.passkey_credentials
              (id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified,
               created_at, for_member)
            values (
              ${newId()}, ${targetUserId}, ${Buffer.from(newId())}, ${Buffer.from("synthetic")}, 0,
              'example.test', true, ${setup.now.toISOString()}::timestamptz, true
            )
          `;
          await identity`
            update identity.sessions
            set fresh_factor_at = ${setup.now.toISOString()}::timestamptz
            where user_id = ${setup.ownerUserId}::uuid and kind = 'tenant'
          `;
          return {
            body: { communitySlug: setup.slug, userId: targetUserId },
            count: async () => {
              const rows = await identity<{ n: number }[]>`
                select count(*)::int as n from identity.passkey_credentials
                where user_id = ${targetUserId} and for_member = true
              `;
              return rows[0]!.n;
            },
          };
        },
      },
    ],
    [
      "POST /v1/access/invitations/create",
      {
        path: "/v1/access/invitations/create",
        // Identity's invitation functions compare against the database clock.
        prepare: async (setup) => {
          counter += 1;
          return {
            body: {
              communitySlug: setup.slug,
              email: `invited_${counter}_${newId().slice(-8)}@example.test`,
              roleKey: "member",
            },
            count: () => countInvitations(setup),
          };
        },
      },
    ],
    [
      "POST /v1/access/invitations/resend",
      {
        path: "/v1/access/invitations/resend",
        // Identity's invitation functions compare against the database clock.
        prepare: async (setup) => {
          counter += 1;
          const invitationId = newId();
          const address = `resend_${counter}_${newId().slice(-8)}@example.test`;
          const addresses = identityInvitationAddresses({ checkout, kms, keyArn: KEY_ARN });
          await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(
              app,
              { orgId: setup.orgId, communityId: setup.communityId },
              async (tx) => {
                await createInvitation(tx, addresses, {
                  invitationId,
                  actorUserId: setup.ownerUserId,
                  address,
                  roleKey: "member",
                  now: new Date(),
                });
              },
            ),
          );
          return {
            body: {
              communitySlug: setup.slug,
              invitationId,
            },
            count: () => invitationResendCount(setup, invitationId),
          };
        },
      },
    ],
    [
      "POST /v1/access/invitations/revoke",
      {
        path: "/v1/access/invitations/revoke",
        // Identity's invitation functions compare against the database clock.
        prepare: async (setup) => {
          counter += 1;
          const invitationId = newId();
          const address = `revoke_${counter}_${newId().slice(-8)}@example.test`;
          const addresses = identityInvitationAddresses({ checkout, kms, keyArn: KEY_ARN });
          await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(
              app,
              { orgId: setup.orgId, communityId: setup.communityId },
              async (tx) => {
                await createInvitation(tx, addresses, {
                  invitationId,
                  actorUserId: setup.ownerUserId,
                  address,
                  roleKey: "member",
                  now: new Date(),
                });
              },
            ),
          );
          return {
            body: {
              communitySlug: setup.slug,
              invitationId,
            },
            count: () => countPendingInvitations(setup),
          };
        },
      },
    ],
    [
      "POST /v1/support/requests/create",
      {
        path: "/v1/support/requests/create",
        prepare: async (setup) => {
          return {
            body: {
              communitySlug: setup.slug,
              category: "question",
              subject: "A question about the guard",
              message: "How does the guard work?",
              confirmedNoPersonalDetails: true,
            },
            count: () => countSupportRequests(setup),
          };
        },
      },
    ],
    [
      "POST /v1/support/requests/reply",
      {
        path: "/v1/support/requests/reply",
        prepare: async (setup) => {
          const requestId = await ownerSupportRequest(setup);
          return {
            body: {
              communitySlug: setup.slug,
              requestId,
              message: "A follow-up about the guard.",
              confirmedNoPersonalDetails: true,
            },
            count: () => countSupportMessages(setup),
          };
        },
      },
    ],
    [
      "POST /v1/support/requests/close",
      {
        path: "/v1/support/requests/close",
        prepare: async (setup) => {
          const requestId = await ownerSupportRequest(setup);
          return {
            body: { communitySlug: setup.slug, requestId },
            count: () => countClosedSupportRequests(setup),
          };
        },
      },
    ],
    [
      "POST /v1/entitlements/toggle",
      {
        path: "/v1/entitlements/toggle",
        prepare: async (setup) => {
          return {
            body: {
              communitySlug: setup.slug,
              key: "people.directory",
              enabled: false,
            },
            count: () => countToggles(setup),
          };
        },
      },
    ],
    [
      "POST /v1/people/create",
      {
        path: "/v1/people/create",
        prepare: async (setup) => {
          return {
            body: {
              communitySlug: setup.slug,
              givenName: "Billing",
              familyName: "Adult",
              email: `billing-${newId().slice(-8)}@example.com`,
            },
            count: () => countPersons(setup),
          };
        },
      },
    ],
    [
      "POST /v1/people/update",
      {
        path: "/v1/people/update",
        prepare: async (setup) => {
          const personId = newId();
          await withAppTransaction(
            app,
            { orgId: setup.orgId, communityId: setup.communityId },
            async (tx) => {
              await tx`
                insert into app.persons (id, org_id, community_id, is_minor, age_basis, given_name, family_name, version)
                values (
                  ${personId}::uuid,
                  current_setting('app.org_id')::uuid,
                  current_setting('app.community_id')::uuid,
                  false,
                  'declared_adult',
                  'Test',
                  'User',
                  1
                )
              `;
            },
          );
          return {
            body: {
              communitySlug: setup.slug,
              personId,
              version: 1,
              givenName: "UpdatedName",
            },
            count: () => personVersion(setup, personId),
          };
        },
      },
    ],
    [
      "POST /v1/people/status",
      {
        path: "/v1/people/status",
        prepare: async (setup) => {
          const personId = newId();
          await withAppTransaction(
            app,
            { orgId: setup.orgId, communityId: setup.communityId },
            async (tx) => {
              await tx`
                insert into app.persons (id, org_id, community_id, is_minor, age_basis, given_name, family_name, version)
                values (
                  ${personId}::uuid,
                  current_setting('app.org_id')::uuid,
                  current_setting('app.community_id')::uuid,
                  false,
                  'declared_adult',
                  'Test',
                  'User',
                  1
                )
              `;
            },
          );
          return {
            body: {
              communitySlug: setup.slug,
              personId,
              version: 1,
              status: "inactive",
            },
            count: () => personVersion(setup, personId),
          };
        },
      },
    ],
    [
      "POST /v1/people/delete",
      {
        path: "/v1/people/delete",
        prepare: async (setup) => {
          const personId = newId();
          await withAppTransaction(
            app,
            { orgId: setup.orgId, communityId: setup.communityId },
            async (tx) => {
              await tx`
                insert into app.persons (id, org_id, community_id, is_minor, age_basis, given_name, family_name, version)
                values (
                  ${personId}::uuid,
                  current_setting('app.org_id')::uuid,
                  current_setting('app.community_id')::uuid,
                  false,
                  'declared_adult',
                  'Test',
                  'User',
                  1
                )
              `;
            },
          );
          return {
            body: {
              communitySlug: setup.slug,
              personId,
              version: 1,
            },
            count: () => countHiddenPersons(setup),
          };
        },
      },
    ],
    [
      "POST /v1/people/restore",
      {
        path: "/v1/people/restore",
        prepare: async (setup) => {
          const personId = newId();
          await withAppTransaction(
            app,
            { orgId: setup.orgId, communityId: setup.communityId },
            async (tx) => {
              await tx`
                insert into app.persons (id, org_id, community_id, is_minor, age_basis, given_name, family_name, version)
                values (
                  ${personId}::uuid,
                  current_setting('app.org_id')::uuid,
                  current_setting('app.community_id')::uuid,
                  false,
                  'declared_adult',
                  'Test',
                  'User',
                  1
                )
              `;
            },
          );
          const hidden = await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(app, { orgId: setup.orgId, communityId: setup.communityId }, (tx) =>
              hidePerson(tx, { personId, actorUserId: setup.ownerUserId }),
            ),
          );
          return {
            body: {
              communitySlug: setup.slug,
              personId,
              version: hidden.version,
            },
            count: () => countHiddenPersons(setup),
          };
        },
      },
    ],
    [
      "POST /v1/people/life-events/create",
      {
        path: "/v1/people/life-events/create",
        prepare: async (setup) => {
          const personId = newId();
          await withAppTransaction(
            app,
            { orgId: setup.orgId, communityId: setup.communityId },
            async (tx) => {
              await tx`
                insert into app.persons (id, org_id, community_id, is_minor, age_basis, given_name, family_name, version)
                values (
                  ${personId}::uuid,
                  current_setting('app.org_id')::uuid,
                  current_setting('app.community_id')::uuid,
                  false,
                  'declared_adult',
                  'Test',
                  'User',
                  1
                )
              `;
            },
          );
          return {
            body: {
              communitySlug: setup.slug,
              personId,
              title: "Parish record",
              type: "baptism",
              date: "2020-05-01",
              place: "St Jude",
              notes: "Initial note",
            },
            count: () => countLifeEvents(setup),
          };
        },
      },
    ],
    [
      "POST /v1/people/life-events/update",
      {
        path: "/v1/people/life-events/update",
        prepare: async (setup) => {
          const personId = newId();
          let eventId!: string;
          let version!: number;
          await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(
              app,
              { orgId: setup.orgId, communityId: setup.communityId },
              async (tx) => {
                await tx`
                  insert into app.persons (id, org_id, community_id, is_minor, age_basis, given_name, family_name, version)
                  values (
                    ${personId}::uuid,
                    current_setting('app.org_id')::uuid,
                    current_setting('app.community_id')::uuid,
                    false,
                    'declared_adult',
                    'Test',
                    'User',
                    1
                  )
                `;
                const created = await createLifeEvent(tx, kms, KEY_ARN, {
                  title: "Parish record",
                  now: setup.now,
                  personId,
                  type: "baptism",
                  date: "2020-05-01",
                  place: "St Jude",
                  notes: "Initial note",
                  actorUserId: setup.ownerUserId,
                });
                eventId = created.eventId;
                version = created.version;
              },
            ),
          );
          return {
            body: {
              communitySlug: setup.slug,
              eventId,
              version,
              title: "Parish record",
              type: "baptism",
              date: "2020-05-02",
              place: "St Jude Updated",
              notes: "Updated note",
            },
            count: () => lifeEventVersion(setup, eventId),
          };
        },
      },
    ],
    [
      "POST /v1/people/life-events/delete",
      {
        path: "/v1/people/life-events/delete",
        prepare: async (setup) => {
          let eventId!: string;
          let version!: number;
          await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(
              app,
              { orgId: setup.orgId, communityId: setup.communityId },
              async (tx) => {
                const household = await createHousehold(tx, kms, KEY_ARN, {
                  now: setup.now,
                  label: "Test Household",
                  actorUserId: setup.ownerUserId,
                });
                const created = await createLifeEvent(tx, kms, KEY_ARN, {
                  title: "Parish record",
                  now: setup.now,
                  householdId: household.householdId,
                  type: "other",
                  date: "2020-05-01",
                  actorUserId: setup.ownerUserId,
                });
                eventId = created.eventId;
                version = created.version;
              },
            ),
          );
          return {
            body: { communitySlug: setup.slug, eventId, version },
            count: () => countHiddenLifeEvents(setup),
          };
        },
      },
    ],
    [
      "POST /v1/people/life-events/restore",
      {
        path: "/v1/people/life-events/restore",
        prepare: async (setup) => {
          let eventId!: string;
          let version!: number;
          await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(
              app,
              { orgId: setup.orgId, communityId: setup.communityId },
              async (tx) => {
                const household = await createHousehold(tx, kms, KEY_ARN, {
                  now: setup.now,
                  label: "Test Household",
                  actorUserId: setup.ownerUserId,
                });
                const created = await createLifeEvent(tx, kms, KEY_ARN, {
                  title: "Parish record",
                  now: setup.now,
                  householdId: household.householdId,
                  type: "other",
                  date: "2020-05-01",
                  actorUserId: setup.ownerUserId,
                });
                eventId = created.eventId;
                version = created.version;
                await hideLifeEvent(tx, {
                  eventId,
                  version,
                  actorUserId: setup.ownerUserId,
                  childView: "admin",
                  now: setup.now,
                }).then((row) => {
                  version = row.version;
                });
              },
            ),
          );
          return {
            body: { communitySlug: setup.slug, eventId, version },
            count: () => countHiddenLifeEvents(setup),
          };
        },
      },
    ],
    [
      "POST /v1/households/create",
      {
        path: "/v1/households/create",
        prepare: async (setup) => {
          return {
            body: {
              communitySlug: setup.slug,
              label: "New Household",
            },
            count: () => countHouseholds(setup),
          };
        },
      },
    ],
    [
      "POST /v1/households/rename",
      {
        path: "/v1/households/rename",
        prepare: async (setup) => {
          const household = await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(app, { orgId: setup.orgId, communityId: setup.communityId }, (tx) =>
              createHousehold(tx, kms, KEY_ARN, {
                now: setup.now,
                label: "Initial Household",
                actorUserId: setup.ownerUserId,
              }),
            ),
          );
          return {
            body: {
              communitySlug: setup.slug,
              householdId: household.householdId,
              version: household.version,
              label: "Renamed Household",
            },
            count: () => householdVersion(setup, household.householdId),
          };
        },
      },
    ],
    [
      "POST /v1/households/members/move-adult",
      {
        path: "/v1/households/members/move-adult",
        prepare: async (setup) => {
          let adultPersonId!: string;
          let targetHouseholdId!: string;
          await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(
              app,
              { orgId: setup.orgId, communityId: setup.communityId },
              async (tx) => {
                const h1 = await createHousehold(tx, kms, KEY_ARN, {
                  now: setup.now,
                  label: "Household 1",
                  actorUserId: setup.ownerUserId,
                });
                const h2 = await createHousehold(tx, kms, KEY_ARN, {
                  now: setup.now,
                  label: "Household 2",
                  actorUserId: setup.ownerUserId,
                });
                targetHouseholdId = h2.householdId;
                const adult = await createPerson(tx, kms, KEY_ARN, {
                  now: setup.now,
                  declaredAdult: true,
                  householdId: h1.householdId,
                  dateOfBirth: null,
                  givenName: "Moving",
                  familyName: "Adult",
                  email: null,
                  phone: null,
                  actorUserId: setup.ownerUserId,
                });
                adultPersonId = adult.personId;
              },
            ),
          );
          return {
            body: {
              communitySlug: setup.slug,
              householdId: targetHouseholdId,
              personId: adultPersonId,
              version: 1,
            },
            count: () => personVersion(setup, adultPersonId),
          };
        },
      },
    ],
    [
      "POST /v1/households/members/add-minor",
      {
        path: "/v1/households/members/add-minor",
        prepare: async (setup) => {
          let householdId!: string;
          let guardianPersonId!: string;
          await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(
              app,
              { orgId: setup.orgId, communityId: setup.communityId },
              async (tx) => {
                const h = await createHousehold(tx, kms, KEY_ARN, {
                  now: setup.now,
                  // Not the child's name: a family label that holds it is refused (spec O3).
                  label: "Household Add Dependant",
                  actorUserId: setup.ownerUserId,
                });
                householdId = h.householdId;
                const guardian = await createPerson(tx, kms, KEY_ARN, {
                  now: setup.now,
                  declaredAdult: true,
                  householdId,
                  dateOfBirth: null,
                  givenName: "Guardian",
                  familyName: "Adult",
                  email: null,
                  phone: null,
                  actorUserId: setup.ownerUserId,
                });
                guardianPersonId = guardian.personId;
              },
            ),
          );
          return {
            body: {
              communitySlug: setup.slug,
              householdId,
              givenName: "Minor",
              familyName: "Child",
              dateOfBirth: "2015-05-10",
              guardianId: guardianPersonId,
              rights: { consent: true, pickup: false, view: true, manage: false },
            },
            count: () => countPersons(setup),
          };
        },
      },
    ],
    [
      "POST /v1/households/members/minor/update",
      {
        path: "/v1/households/members/minor/update",
        prepare: async (setup) => {
          const family = await seedChildFamily(setup);
          return {
            body: {
              communitySlug: setup.slug,
              personId: family.childId,
              version: 1,
              givenName: "Edited",
            },
            count: () => personVersion(setup, family.childId),
          };
        },
      },
    ],
    [
      "POST /v1/households/members/minor/move",
      {
        path: "/v1/households/members/minor/move",
        prepare: async (setup) => {
          const family = await seedChildFamily(setup);
          return {
            body: {
              communitySlug: setup.slug,
              personId: family.childId,
              version: 1,
              targetHouseholdId: family.targetHouseholdId,
              guardianId: family.targetGuardianId,
            },
            count: () => personVersion(setup, family.childId),
          };
        },
      },
    ],
    [
      "POST /v1/households/members/minor/delete",
      {
        path: "/v1/households/members/minor/delete",
        prepare: async (setup) => {
          const family = await seedChildFamily(setup);
          return {
            body: { communitySlug: setup.slug, personId: family.childId, version: 1 },
            count: () => personVersion(setup, family.childId),
          };
        },
      },
    ],
    [
      "POST /v1/households/members/minor/restore",
      {
        path: "/v1/households/members/minor/restore",
        prepare: async (setup) => {
          const family = await seedChildFamily(setup);
          // The child starts hidden, so the restore has something to restore.
          await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(app, { orgId: setup.orgId, communityId: setup.communityId }, (tx) =>
              hideMinor(tx, {
                personId: family.childId,
                version: 1,
                actorUserId: setup.ownerUserId,
              }),
            ),
          );
          return {
            body: { communitySlug: setup.slug, personId: family.childId, version: 2 },
            count: () => personVersion(setup, family.childId),
          };
        },
      },
    ],
    [
      "POST /v1/households/members/add-adult",
      {
        path: "/v1/households/members/add-adult",
        prepare: async (setup) => {
          let householdId!: string;
          await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(
              app,
              { orgId: setup.orgId, communityId: setup.communityId },
              async (tx) => {
                const h = await createHousehold(tx, kms, KEY_ARN, {
                  now: setup.now,
                  label: "Household Add Adult",
                  actorUserId: setup.ownerUserId,
                });
                householdId = h.householdId;
              },
            ),
          );
          return {
            body: {
              communitySlug: setup.slug,
              householdId,
              givenName: "Adult",
              familyName: "Member",
            },
            count: () => countPersons(setup),
          };
        },
      },
    ],
    [
      "POST /v1/households/guardians/link",
      {
        path: "/v1/households/guardians/link",
        prepare: async (setup) => {
          let householdId!: string;
          let secondGuardianId!: string;
          let childPersonId!: string;
          await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(
              app,
              { orgId: setup.orgId, communityId: setup.communityId },
              async (tx) => {
                const h = await createHousehold(tx, kms, KEY_ARN, {
                  now: setup.now,
                  label: "Household Two Guardians",
                  actorUserId: setup.ownerUserId,
                });
                householdId = h.householdId;
                const g1 = await createPerson(tx, kms, KEY_ARN, {
                  now: setup.now,
                  declaredAdult: true,
                  householdId,
                  dateOfBirth: null,
                  givenName: "First",
                  familyName: "Guardian",
                  email: null,
                  phone: null,
                  actorUserId: setup.ownerUserId,
                });
                const minor = await addMinor(tx, kms, KEY_ARN, {
                  now: setup.now,
                  householdId,
                  givenName: "Link",
                  familyName: "Child",
                  dateOfBirth: "2015-05-10",
                  guardianId: g1.personId,
                  actorUserId: setup.ownerUserId,
                });
                childPersonId = minor.personId;
                const g2 = await createPerson(tx, kms, KEY_ARN, {
                  now: setup.now,
                  declaredAdult: true,
                  householdId,
                  dateOfBirth: null,
                  givenName: "Second",
                  familyName: "Guardian",
                  email: null,
                  phone: null,
                  actorUserId: setup.ownerUserId,
                });
                secondGuardianId = g2.personId;
              },
            ),
          );
          return {
            body: {
              communitySlug: setup.slug,
              householdId,
              guardianId: secondGuardianId,
              childId: childPersonId,
              rights: { consent: true, pickup: false, view: true, manage: false },
            },
            count: () => countGuardianLinks(setup),
          };
        },
      },
    ],
    [
      "POST /v1/households/guardians/unlink",
      {
        path: "/v1/households/guardians/unlink",
        prepare: async (setup) => {
          let householdId!: string;
          let linkToUnlinkId!: string;
          await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(
              app,
              { orgId: setup.orgId, communityId: setup.communityId },
              async (tx) => {
                const h = await createHousehold(tx, kms, KEY_ARN, {
                  now: setup.now,
                  // Not the child's name: a family label that holds it is refused (spec O3).
                  label: "Household Remove Guardian",
                  actorUserId: setup.ownerUserId,
                });
                householdId = h.householdId;
                const g1 = await createPerson(tx, kms, KEY_ARN, {
                  now: setup.now,
                  declaredAdult: true,
                  householdId,
                  dateOfBirth: null,
                  givenName: "First",
                  familyName: "Guardian",
                  email: null,
                  phone: null,
                  actorUserId: setup.ownerUserId,
                });
                const minor = await addMinor(tx, kms, KEY_ARN, {
                  now: setup.now,
                  householdId,
                  givenName: "Unlink",
                  familyName: "Child",
                  dateOfBirth: "2015-05-10",
                  guardianId: g1.personId,
                  actorUserId: setup.ownerUserId,
                });
                linkToUnlinkId = minor.linkId;
                const g2 = await createPerson(tx, kms, KEY_ARN, {
                  now: setup.now,
                  declaredAdult: true,
                  householdId,
                  dateOfBirth: null,
                  givenName: "Second",
                  familyName: "Guardian",
                  email: null,
                  phone: null,
                  actorUserId: setup.ownerUserId,
                });
                await linkGuardian(tx, {
                  now: setup.now,
                  householdId,
                  guardianPersonId: g2.personId,
                  childPersonId: minor.personId,
                  consent: true,
                  pickup: false,
                  view: true,
                  manage: false,
                  actorUserId: setup.ownerUserId,
                });
              },
            ),
          );
          return {
            body: {
              communitySlug: setup.slug,
              householdId,
              linkId: linkToUnlinkId,
            },
            count: () => countGuardianLinks(setup),
          };
        },
      },
    ],
    [
      "POST /v1/households/status",
      {
        path: "/v1/households/status",
        prepare: async (setup) => {
          const household = await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(app, { orgId: setup.orgId, communityId: setup.communityId }, (tx) =>
              createHousehold(tx, kms, KEY_ARN, {
                now: setup.now,
                label: "Household Status",
                actorUserId: setup.ownerUserId,
              }),
            ),
          );
          return {
            body: {
              communitySlug: setup.slug,
              householdId: household.householdId,
              version: household.version,
              status: "inactive",
            },
            count: () => householdVersion(setup, household.householdId),
          };
        },
      },
    ],
    [
      "POST /v1/households/delete",
      {
        path: "/v1/households/delete",
        prepare: async (setup) => {
          const household = await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(app, { orgId: setup.orgId, communityId: setup.communityId }, (tx) =>
              createHousehold(tx, kms, KEY_ARN, {
                now: setup.now,
                label: "Household Delete",
                actorUserId: setup.ownerUserId,
              }),
            ),
          );
          return {
            body: {
              communitySlug: setup.slug,
              householdId: household.householdId,
              version: household.version,
            },
            count: () => householdVersion(setup, household.householdId),
          };
        },
      },
    ],
    [
      "POST /v1/households/restore",
      {
        path: "/v1/households/restore",
        prepare: async (setup) => {
          let householdId!: string;
          let version!: number;
          await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(
              app,
              { orgId: setup.orgId, communityId: setup.communityId },
              async (tx) => {
                const h = await createHousehold(tx, kms, KEY_ARN, {
                  now: setup.now,
                  label: "Household Restore",
                  actorUserId: setup.ownerUserId,
                });
                const hidden = await hideHousehold(tx, {
                  householdId: h.householdId,
                  version: h.version,
                  actorUserId: setup.ownerUserId,
                });
                householdId = hidden.householdId;
                version = hidden.version;
              },
            ),
          );
          return {
            body: {
              communitySlug: setup.slug,
              householdId,
              version,
            },
            count: () => householdVersion(setup, householdId),
          };
        },
      },
    ],
    [
      "POST /v1/pastoral-notes/create",
      {
        path: "/v1/pastoral-notes/create",
        prepare: async (setup) => {
          const note = await seedPastoralNote(setup);
          return {
            body: {
              communitySlug: setup.slug,
              householdId: note.householdId,
              body: "Another visit.",
              noChildDetails: true,
            },
            count: () => note.total(),
          };
        },
      },
    ],
    [
      "POST /v1/pastoral-notes/update",
      {
        path: "/v1/pastoral-notes/update",
        prepare: async (setup) => {
          const note = await seedPastoralNote(setup);
          return {
            body: {
              communitySlug: setup.slug,
              householdId: note.householdId,
              noteId: note.noteId,
              version: 1,
              body: "Changed.",
              noChildDetails: true,
            },
            count: () => note.total(),
          };
        },
      },
    ],
    [
      "POST /v1/pastoral-notes/delete",
      {
        path: "/v1/pastoral-notes/delete",
        prepare: async (setup) => {
          const note = await seedPastoralNote(setup);
          return {
            body: {
              communitySlug: setup.slug,
              householdId: note.householdId,
              noteId: note.noteId,
            },
            count: () => note.total(),
          };
        },
      },
    ],
    [
      "POST /v1/households/emergency-contacts/save",
      {
        path: "/v1/households/emergency-contacts/save",
        prepare: async (setup) => {
          const household = await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(app, { orgId: setup.orgId, communityId: setup.communityId }, (tx) =>
              createHousehold(tx, kms, KEY_ARN, {
                now: setup.now,
                label: "Household Emergency Contacts",
                actorUserId: setup.ownerUserId,
              }),
            ),
          );
          return {
            body: {
              communitySlug: setup.slug,
              householdId: household.householdId,
              version: household.version,
              contacts: [
                {
                  name: "Emergency Contact",
                  phone: "+61 411 555 000",
                  relationship: "friend",
                },
              ],
            },
            count: () => householdVersion(setup, household.householdId),
          };
        },
      },
    ],
    [
      "POST /v1/engagement/service-times/save",
      {
        path: "/v1/engagement/service-times/save",
        prepare: async (setup) => {
          return {
            body: {
              communitySlug: setup.slug,
              html: "<p>Sunday Mass 10:00 AM</p>",
              version: 0,
            },
            count: () => countServiceTimes(setup),
          };
        },
      },
    ],
    [
      "POST /v1/giving/campaigns/create",
      {
        path: "/v1/giving/campaigns/create",
        prepare: async (setup) => ({
          body: { communitySlug: setup.slug, ...campaignInput("Guard campaign") },
          count: () => campaignMeasure(setup),
        }),
      },
    ],
    [
      "POST /v1/giving/campaigns/update",
      {
        path: "/v1/giving/campaigns/update",
        prepare: async (setup) => {
          const seeded = await seedCampaign(setup);
          return {
            body: {
              communitySlug: setup.slug,
              id: seeded.id,
              expectedUpdatedAt: seeded.updatedAt,
              ...campaignInput(CAMPAIGN_EDITED_TITLE),
            },
            count: () => campaignMeasure(setup, true),
          };
        },
      },
    ],
    [
      "POST /v1/giving/campaigns/delete",
      {
        path: "/v1/giving/campaigns/delete",
        prepare: async (setup) => {
          const seeded = await seedCampaign(setup);
          return {
            body: { communitySlug: setup.slug, id: seeded.id },
            count: () => campaignMeasure(setup),
          };
        },
      },
    ],
    [
      "POST /v1/giving/settings/save",
      {
        path: "/v1/giving/settings/save",
        prepare: async (setup) => ({
          body: {
            communitySlug: setup.slug,
            legalName: "Guard Parish",
            abn: null,
            isDgr: false,
            receiptPrefix: "GD",
            useDefaultWording: true,
            wording: null,
          },
          count: () => settingsMeasure(setup),
        }),
      },
    ],
    [
      "POST /v1/engagement/notices/create",
      {
        path: "/v1/engagement/notices/create",
        prepare: async (setup) => ({
          body: {
            communitySlug: setup.slug,
            timeZone: NOTICE_ZONE,
            title: "Guard notice",
            html: "<p>Synthetic notice</p>",
            category: "general",
            priority: "medium",
            publishDate: "2026-10-19",
            isActive: true,
          },
          count: () => noticeMeasure(setup, "notices"),
        }),
      },
    ],
    [
      "POST /v1/engagement/notices/update",
      {
        path: "/v1/engagement/notices/update",
        prepare: async (setup) => {
          const seeded = await seedNotice(setup);
          return {
            body: {
              communitySlug: setup.slug,
              timeZone: NOTICE_ZONE,
              id: seeded.id,
              expectedUpdatedAt: seeded.updatedAt,
              title: NOTICE_EDITED_TITLE,
              html: "<p>Synthetic notice</p>",
              category: "general",
              priority: "medium",
              publishDate: "2026-10-19",
              isActive: true,
            },
            count: () => noticeMeasure(setup, "edited"),
          };
        },
      },
    ],
    [
      "POST /v1/engagement/notices/duplicate",
      {
        path: "/v1/engagement/notices/duplicate",
        prepare: async (setup) => {
          const seeded = await seedNotice(setup);
          return {
            body: { communitySlug: setup.slug, timeZone: NOTICE_ZONE, id: seeded.id },
            count: () => noticeMeasure(setup, "notices"),
          };
        },
      },
    ],
    [
      "POST /v1/engagement/notices/delete",
      {
        path: "/v1/engagement/notices/delete",
        prepare: async (setup) => {
          const seeded = await seedNotice(setup);
          return {
            body: { communitySlug: setup.slug, ids: [seeded.id] },
            count: () => noticeMeasure(setup, "notices"),
          };
        },
      },
    ],
    [
      "POST /v1/engagement/notices/restore",
      {
        path: "/v1/engagement/notices/restore",
        prepare: async (setup) => {
          const id = await seedDeletedNotice(setup);
          return {
            body: { communitySlug: setup.slug, id },
            count: () => noticeMeasure(setup, "notices"),
          };
        },
      },
    ],
    [
      "POST /v1/engagement/notices/delete-now",
      {
        path: "/v1/engagement/notices/delete-now",
        prepare: async (setup) => {
          const id = await seedDeletedNotice(setup);
          return {
            body: { communitySlug: setup.slug, id },
            count: () => noticeMeasure(setup, "stored"),
          };
        },
      },
    ],
    [
      "POST /v1/engagement/notices/approve",
      {
        path: "/v1/engagement/notices/approve",
        prepare: async (setup) => {
          const seeded = await seedNotice(setup);
          return {
            body: {
              communitySlug: setup.slug,
              timeZone: NOTICE_ZONE,
              id: seeded.id,
              expectedUpdatedAt: seeded.updatedAt,
            },
            count: () => noticeMeasure(setup, "approved"),
          };
        },
      },
    ],
    [
      "POST /v1/engagement/notices/reject",
      {
        path: "/v1/engagement/notices/reject",
        prepare: async (setup) => {
          const seeded = await seedNotice(setup);
          return {
            body: {
              communitySlug: setup.slug,
              timeZone: NOTICE_ZONE,
              id: seeded.id,
              expectedUpdatedAt: seeded.updatedAt,
              reason: "Synthetic reason",
            },
            count: () => noticeMeasure(setup, "rejected"),
          };
        },
      },
    ],
    [
      "POST /v1/engagement/notices/pin",
      {
        path: "/v1/engagement/notices/pin",
        prepare: async (setup) => {
          const seeded = await seedNotice(setup, { approved: true });
          return {
            body: { communitySlug: setup.slug, timeZone: NOTICE_ZONE, id: seeded.id },
            count: () => noticeMeasure(setup, "pinned"),
          };
        },
      },
    ],
    [
      "POST /v1/engagement/notices/unpin",
      {
        path: "/v1/engagement/notices/unpin",
        prepare: async (setup) => {
          const seeded = await seedNotice(setup, { approved: true, pinned: true });
          return {
            body: { communitySlug: setup.slug, timeZone: NOTICE_ZONE, id: seeded.id },
            count: () => noticeMeasure(setup, "pinned"),
          };
        },
      },
    ],
    [
      "POST /v1/broadcasts/create",
      {
        path: "/v1/broadcasts/create",
        prepare: async (setup) => ({
          body: {
            communitySlug: setup.slug,
            clientKey: newId(),
            subject: "Guard broadcast",
            body: "Guard broadcast body",
            schedule: null,
          },
          count: () => broadcastCount(setup),
        }),
      },
    ],
    [
      "POST /v1/broadcasts/delete",
      {
        path: "/v1/broadcasts/delete",
        prepare: async (setup) => {
          const id = await seedBroadcast(setup);
          return {
            body: { communitySlug: setup.slug, id },
            count: () => broadcastCount(setup),
          };
        },
      },
    ],
    [
      "POST /v1/engagement/events/create",
      {
        path: "/v1/engagement/events/create",
        prepare: async (setup) => ({
          body: {
            communitySlug: setup.slug,
            timeZone: EVENT_ZONE,
            title: "Guard event",
            action: "draft",
          },
          count: () => eventMeasure(setup, "events"),
        }),
      },
    ],
    [
      "POST /v1/engagement/events/update",
      {
        path: "/v1/engagement/events/update",
        prepare: async (setup) => {
          const seeded = await seedEvent(setup);
          return {
            body: {
              communitySlug: setup.slug,
              timeZone: EVENT_ZONE,
              id: seeded.id,
              expectedUpdatedAt: seeded.updatedAt,
              title: EVENT_EDITED_TITLE,
              action: "draft",
            },
            count: () => eventMeasure(setup, "edited"),
          };
        },
      },
    ],
    [
      "POST /v1/engagement/events/unpublish",
      {
        path: "/v1/engagement/events/unpublish",
        prepare: async (setup) => {
          const seeded = await seedEvent(setup, { publish: true });
          return {
            body: {
              communitySlug: setup.slug,
              timeZone: EVENT_ZONE,
              id: seeded.id,
              expectedUpdatedAt: seeded.updatedAt,
            },
            count: () => eventMeasure(setup, "drafts"),
          };
        },
      },
    ],
    [
      "POST /v1/engagement/events/duplicate",
      {
        path: "/v1/engagement/events/duplicate",
        prepare: async (setup) => {
          const seeded = await seedEvent(setup);
          return {
            body: { communitySlug: setup.slug, timeZone: EVENT_ZONE, id: seeded.id },
            count: () => eventMeasure(setup, "events"),
          };
        },
      },
    ],
    [
      "POST /v1/engagement/events/delete",
      {
        path: "/v1/engagement/events/delete",
        prepare: async (setup) => {
          const seeded = await seedEvent(setup);
          return {
            body: { communitySlug: setup.slug, id: seeded.id },
            count: () => eventMeasure(setup, "events"),
          };
        },
      },
    ],
    [
      "POST /v1/engagement/events/restore",
      {
        path: "/v1/engagement/events/restore",
        prepare: async (setup) => {
          const id = await seedDeletedEvent(setup);
          return {
            body: { communitySlug: setup.slug, id },
            count: () => eventMeasure(setup, "events"),
          };
        },
      },
    ],
    [
      "POST /v1/engagement/events/delete-now",
      {
        path: "/v1/engagement/events/delete-now",
        prepare: async (setup) => {
          const id = await seedDeletedEvent(setup);
          return {
            body: { communitySlug: setup.slug, id },
            count: () => eventMeasure(setup, "stored"),
          };
        },
      },
    ],
    [
      "POST /v1/engagement/events/rsvps/add",
      {
        path: "/v1/engagement/events/rsvps/add",
        prepare: async (setup) => {
          const seeded = await seedEvent(setup, { publish: true, withPerson: true });
          return {
            body: {
              communitySlug: setup.slug,
              eventId: seeded.id,
              personId: seeded.personId,
              status: "attending",
            },
            count: () => eventMeasure(setup, "rsvps"),
          };
        },
      },
    ],
    [
      "POST /v1/engagement/events/rsvps/delete",
      {
        path: "/v1/engagement/events/rsvps/delete",
        prepare: async (setup) => {
          const seeded = await seedEvent(setup, { publish: true, withRsvp: true });
          return {
            body: {
              communitySlug: setup.slug,
              eventId: seeded.id,
              rsvpId: seeded.rsvpId,
            },
            count: () => eventMeasure(setup, "rsvps"),
          };
        },
      },
    ],
    [
      "POST /v1/groups/create",
      {
        path: "/v1/groups/create",
        prepare: async (setup) => ({
          body: { communitySlug: setup.slug, name: "Guard Choir", kind: "group" },
          count: () => groupMeasure(setup, "groups"),
        }),
      },
    ],
    [
      "POST /v1/groups/update",
      {
        path: "/v1/groups/update",
        prepare: async (setup) => {
          const seeded = await seedGroup(setup);
          return {
            body: {
              communitySlug: setup.slug,
              groupId: seeded.groupId,
              updatedAt: seeded.updatedAt,
              description: "Updated by the guard test",
            },
            count: () => groupMeasure(setup, "description"),
          };
        },
      },
    ],
    [
      "POST /v1/groups/archive",
      {
        path: "/v1/groups/archive",
        prepare: async (setup) => {
          const seeded = await seedGroup(setup);
          return {
            body: { communitySlug: setup.slug, groupId: seeded.groupId },
            count: () => groupMeasure(setup, "archived"),
          };
        },
      },
    ],
    [
      "POST /v1/groups/restore",
      {
        path: "/v1/groups/restore",
        prepare: async (setup) => {
          const seeded = await seedGroup(setup, { archived: true });
          return {
            body: { communitySlug: setup.slug, groupId: seeded.groupId },
            count: () => groupMeasure(setup, "active"),
          };
        },
      },
    ],
    [
      "POST /v1/groups/members/add",
      {
        path: "/v1/groups/members/add",
        prepare: async (setup) => {
          const seeded = await seedGroup(setup, { member: "out" });
          return {
            body: {
              communitySlug: setup.slug,
              groupId: seeded.groupId,
              personIds: [seeded.personId],
            },
            count: () => groupMeasure(setup, "members"),
          };
        },
      },
    ],
    [
      "POST /v1/groups/members/remove",
      {
        path: "/v1/groups/members/remove",
        prepare: async (setup) => {
          const seeded = await seedGroup(setup, { member: "in" });
          return {
            body: {
              communitySlug: setup.slug,
              groupId: seeded.groupId,
              personId: seeded.personId,
            },
            count: () => groupMeasure(setup, "members"),
          };
        },
      },
    ],
    [
      "POST /v1/groups/members/role",
      {
        path: "/v1/groups/members/role",
        prepare: async (setup) => {
          const seeded = await seedGroup(setup, { member: "in" });
          return {
            body: {
              communitySlug: setup.slug,
              groupId: seeded.groupId,
              personId: seeded.personId,
              role: "leader",
            },
            count: () => groupMeasure(setup, "leaders"),
          };
        },
      },
    ],
  ]);

  beforeAll(async () => {
    runtime = loadRuntime();
    const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      await applyProductMigrations(migration);
    } finally {
      await migration.end({ timeout: 1 });
    }

    identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    kms = createLocalKmsPort();
    mail = new MemoryMail();
    await identity`delete from identity.identity_keys`;

    const env = envFor(PORT);
    const serverRoutes = [
      ...authRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        mail,
        notice: rejectingSecondFactorNotice,
        now: () => now,
        authHostname: AUTH_HOSTNAME,
        log: () => undefined,
      }),
      ...accessRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
        memberAccountMail: {
          sendDeleted: () => Promise.resolve(),
          sendPasskeyAdded: () => Promise.resolve(),
          sendPasskeyReset: () => Promise.resolve(),
        },
      }),
      ...invitationRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        // Identity's invitation functions compare against the database clock.
        now: () => new Date(),
        apiHostname: API_HOSTNAME,
        adminOrigin: "https://admin.example.test",
        mail: {
          send: async () => {},
        },
        log: () => undefined,
        guardLog: () => undefined,
      }),
      ...entitlementRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
      }),
      ...peopleRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
      }),
      ...householdRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
      }),
      ...lifeEventRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        files: undefined,
        log: () => undefined,
        guardLog: () => undefined,
      }),
      ...engagementRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
      }),
      // No upload is made or checked here: the billing guard answers first, and no test in this
      // file may reach S3. The complete route reads the stored purpose before the guard, from the
      // database alone.
      ...filesRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
        files: () => ({
          createUpload: () => Promise.reject(new Error("no S3 in this test")),
          completeUpload: () => Promise.reject(new Error("no S3 in this test")),
          uploadPurpose: () => Promise.resolve(null),
        }),
      }),
      ...bulletinRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        sendingEnabled: () => true,
        pushSendingEnabled: async () => false,
        log: () => undefined,
        guardLog: () => undefined,
        housekeepingLog: () => undefined,
        ports: () => {
          throw new Error("no S3 in this test");
        },
      }),
      ...certificationsRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
        sealer: createRecordsSealer({ kms: () => kms, keyArn: KEY_ARN }),
        files: () => {
          throw new Error("no S3 in this test");
        },
      }),
      ...pastoralNotesRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
      }),
      ...recordsRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
        sealer: createRecordsSealer({ kms: () => kms, keyArn: KEY_ARN }),
        files: () => {
          throw new Error("no S3 in this test");
        },
      }),
      ...volunteersRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
        sealer: createVolunteersSealer({ kms: () => kms, keyArn: KEY_ARN }),
        files: () => {
          throw new Error("no S3 in this test");
        },
      }),
      ...membershipsRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
        sealer: createMembershipsSealer({ kms: () => kms, keyArn: KEY_ARN }),
        provider: {} as never,
        testEmail: {
          mail: undefined,
          brake: { holds: async () => false, sent: () => {} },
          readEmails: async () => new Map(),
          limiter: () => ({ hit: async () => true }),
        },
      }),
      ...shopRoutes({
        sealer: createFormSealer({ kms: () => kms, keyArn: KEY_ARN }),
        provider: {} as never,
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
      }),
      ...communityInfoRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        publicBaseUrl: "https://files.example.test",
        log: () => undefined,
        guardLog: () => undefined,
        housekeepingLog: () => undefined,
        ports: () => {
          throw new Error("no S3 in this test");
        },
      }),
      ...mobileHomeRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        publicBaseUrl: "https://files.example.test",
        log: () => undefined,
        guardLog: () => undefined,
        housekeepingLog: () => undefined,
        ports: () => {
          throw new Error("no S3 in this test");
        },
      }),
      // The notice routes never reach S3, so every one is exercised in full.
      ...noticeRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        sendingEnabled: () => true,
        pushSendingEnabled: async () => false,
        log: () => undefined,
        guardLog: () => undefined,
        ports: (sql) => ({
          notices: createNoticesRepository({ sql: sql as typeof app, now: () => now }),
        }),
      }),
      ...eventRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        sendingEnabled: () => true,
        pushSendingEnabled: async () => false,
        log: () => undefined,
        guardLog: () => undefined,
        ports: (sql) => ({
          events: createEventsRepository({
            sql: sql as typeof app,
            people: createEventRsvpPeoplePort({ kms, keyArn: KEY_ARN }),
            now: () => now,
          }),
        }),
      }),
      ...broadcastRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        enabled: () => true,
        log: () => undefined,
        guardLog: () => undefined,
      }),
      ...enquiriesRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
        ports: (sql) => ({
          enquiries: createEnquiriesRepository({
            sql: sql as typeof app,
            clock: { now: () => now },
            sealer: createFormSealer({ kms: () => kms, keyArn: KEY_ARN }),
          }),
          submissions: createSubmissionsRepository({
            sql: sql as typeof app,
            clock: { now: () => now },
          }),
        }),
      }),
      ...formsRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
        ports: (sql) => ({
          forms: createFormsRepository({ sql: sql as typeof app, clock: { now: () => now } }),
          recipients: createRecipientsRepository({ sql: sql as typeof app }),
          origins: createOriginsRepository({ sql: sql as typeof app }),
        }),
      }),
      // The settings routes that call GivingJar are only exercised up to the guard: the provider
      // port throws if anything reaches it.
      ...givingCampaignRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
        ports: (sql) => ({
          campaigns: createCampaignRepository({ sql: sql as typeof app, now: () => now }),
        }),
      }),
      ...givingDonationRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
        ports: () => ({
          donations: new Proxy({} as never, {
            get: () => () => {
              throw new Error("no donations repository in this test");
            },
          }),
          finance: new Proxy({} as never, {
            get: () => () => {
              throw new Error("no finance repository in this test");
            },
          }),
          links: new Proxy({} as never, {
            get: () => () => {
              throw new Error("no links repository in this test");
            },
          }),
        }),
      }),
      ...givingGiftRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
        ports: () => ({
          gifts: new Proxy({} as never, {
            get: () => () => {
              throw new Error("no gifts repository in this test");
            },
          }),
          links: new Proxy({} as never, {
            get: () => () => {
              throw new Error("no links repository in this test");
            },
          }),
          statements: new Proxy({} as never, {
            get: () => () => {
              throw new Error("no statements repository in this test");
            },
          }),
          receipts: new Proxy({} as never, {
            get: () => () => {
              throw new Error("no receipts repository in this test");
            },
          }),
          donations: new Proxy({} as never, {
            get: () => () => {
              throw new Error("no donations repository in this test");
            },
          }),
        }),
      }),
      ...givingStatementRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
        statementMail: false,
        sendHeld: async () => false,
        ports: () => ({
          statements: new Proxy({} as never, {
            get: () => () => {
              throw new Error("no statements repository in this test");
            },
          }),
        }),
      }),
      ...givingSettingsRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        adminOrigin: "https://admin.example.test",
        log: () => undefined,
        guardLog: () => undefined,
        ports: (sql) => ({
          settings: createSettingsRepository({ sql: sql as typeof app, now: () => now }),
          payments: new Proxy({} as never, {
            get: () => () => {
              throw new Error("no GivingJar in this test");
            },
          }),
        }),
      }),
      ...groupsRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
      }),
      ...supportRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
        enabled: true,
        receiptMail: rejectingSupportReceiptMail,
      }),
    ];

    server = startServer({
      env,
      routes: serverRoutes,
    });

    await new Promise<void>((resolve, reject) => {
      if (server.listening) {
        resolve();
        return;
      }
      server.once("listening", () => resolve());
      server.once("error", reject);
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
    if (userIds.length > 0) {
      await identity`delete from identity.backup_codes where user_id in ${identity(userIds)}`;
      await identity`delete from identity.totp_credentials where user_id in ${identity(userIds)}`;
      await identity`delete from identity.sessions where user_id in ${identity(userIds)}`;
      await identity`delete from identity.users where id in ${identity(userIds)}`;
    }
    await identity`delete from identity.identity_keys`;
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  });

  it("guards every write route through the gate: 2xx and row count changes in ok, 402 with empty body and unchanged rows in read_only (pin 14)", async () => {
    const env = envFor(PORT);
    const prodRoutes = productionRoutes(env, pem);
    // The files routes call S3 after the guard, and no test here may reach AWS. They are exercised
    // up to the guard in the next test and end to end in files-routes.test.ts.
    const prodWriteKeys = new Set(
      prodRoutes
        .filter((r) => (r as { billing?: string }).billing === "write")
        .map((r) => `${r.method} ${r.pattern}`)
        .filter((key) => !FILES_ROUTE_KEYS.includes(key))
        .filter((key) => !BULLETIN_WRITE_ROUTE_KEYS.includes(key))
        .filter((key) => !CERTIFICATION_WRITE_ROUTE_KEYS.includes(key))
        .filter((key) => !RECORDS_WRITE_ROUTE_KEYS.includes(key))
        .filter((key) => !VOLUNTEERS_WRITE_ROUTE_KEYS.includes(key))
        .filter((key) => !MEMBERSHIP_WRITE_ROUTE_KEYS.includes(key))
        .filter((key) => !SHOP_WRITE_ROUTE_KEYS.includes(key))
        .filter((key) => !COMMUNITY_INFO_WRITE_ROUTE_KEYS.includes(key))
        .filter((key) => !MOBILE_HOME_WRITE_ROUTE_KEYS.includes(key))
        .filter((key) => !GIVING_PROVIDER_WRITE_ROUTE_KEYS.includes(key))
        .filter((key) => !GIVING_DONATION_WRITE_ROUTE_KEYS.includes(key)),
    );

    // Verify fixture map covers exactly all write routes
    expect(new Set(fixtureMap.keys())).toEqual(prodWriteKeys);

    for (const [key, fixture] of fixtureMap) {
      // 1. Fresh setup with A 'ok'
      const setupOk = await createFreshSetup("ok");
      const preparedOk = await fixture.prepare(setupOk);
      const countBeforeOk = await preparedOk.count();
      const resOk = await post(fixture.path, preparedOk.body, setupOk.token);

      expect(resOk.status, `expected 2xx for ${key} in ok state`).toBeGreaterThanOrEqual(200);
      expect(resOk.status, `expected 2xx for ${key} in ok state`).toBeLessThan(300);

      const countAfterOk = await preparedOk.count();
      expect(countAfterOk, `expected row count change for ${key} in ok state`).not.toBe(
        countBeforeOk,
      );

      // 2. Fresh setup with A 'read_only'
      const setupRo = await createFreshSetup("read_only");
      const preparedRo = await fixture.prepare(setupRo);
      const countBeforeRo = await preparedRo.count();
      const resRo = await post(fixture.path, preparedRo.body, setupRo.token);

      expect(resRo.status, `expected 402 for ${key} in read_only state`).toBe(402);
      expect(await resRo.text(), `expected empty body for ${key} in read_only state`).toBe("");

      const countAfterRo = await preparedRo.count();
      expect(countAfterRo, `expected row count unchanged for ${key} in read_only state`).toBe(
        countBeforeRo,
      );

      // 3. Fresh setup, billing ok, community suspended: 423 with the one error code, no change
      // (spec D3, setting 10).
      const setupSusp = await createFreshSetup("ok");
      const preparedSusp = await fixture.prepare(setupSusp);
      await suspendCommunity(setupSusp);
      const countBeforeSusp = await preparedSusp.count();
      const resSusp = await post(fixture.path, preparedSusp.body, setupSusp.token);

      expect(resSusp.status, `expected 423 for ${key} in a suspended community`).toBe(423);
      expect(await resSusp.json(), `expected the error code for ${key}`).toEqual({
        error: "community_suspended",
      });
      expect(
        await preparedSusp.count(),
        `expected row count unchanged for ${key} in a suspended community`,
      ).toBe(countBeforeSusp);
    }
  }, 120_000);

  it("still answers the forms' Deleted list in the read_only state, being a read", async () => {
    const setup = await createFreshSetup("read_only");
    const listed = await post("/v1/forms/deleted/list", { communitySlug: setup.slug }, setup.token);
    expect(listed.status).toBe(200);
  }, 30_000);

  it("refuses both files routes with 402 and an empty body in the read_only state, before any S3 call", async () => {
    const routes = productionRoutes(envFor(PORT), pem);
    const present = routes
      .filter((r) => (r as { billing?: string }).billing === "write")
      .map((r) => `${r.method} ${r.pattern}`);
    for (const key of FILES_ROUTE_KEYS) {
      expect(present).toContain(key);
    }
    const setup = await createFreshSetup("read_only");
    const upload = await post(
      "/v1/files/uploads",
      {
        communitySlug: setup.slug,
        purpose: "bulletin_pdf",
        contentType: "application/pdf",
        size: 1024,
      },
      setup.token,
    );
    expect(upload.status).toBe(402);
    expect(await upload.text()).toBe("");
    const complete = await post(
      "/v1/files/uploads/complete",
      { communitySlug: setup.slug, uploadId: newId() },
      setup.token,
    );
    expect(complete.status).toBe(402);
    expect(await complete.text()).toBe("");
  }, 30_000);

  it("refuses the two giving settings routes that call the provider with 402 and an empty body in the read_only state, before any provider call", async () => {
    const routes = productionRoutes(envFor(PORT), pem);
    const present = routes
      .filter((r) => (r as { billing?: string }).billing === "write")
      .map((r) => `${r.method} ${r.pattern}`);
    for (const key of GIVING_PROVIDER_WRITE_ROUTE_KEYS) {
      expect(present).toContain(key);
    }
    const setup = await createFreshSetup("read_only");
    for (const route of ["onboarding-link", "refresh-status"]) {
      const response = await post(
        `/v1/giving/settings/${route}`,
        { communitySlug: setup.slug },
        setup.token,
      );
      expect(response.status, route).toBe(402);
      expect(await response.text()).toBe("");
    }
  }, 30_000);

  it("refuses the giving donation write routes with 402 and an empty body in the read_only state, before any handler work", async () => {
    const routes = productionRoutes(envFor(PORT), pem);
    const present = routes
      .filter((r) => (r as { billing?: string }).billing === "write")
      .map((r) => `${r.method} ${r.pattern}`);
    for (const key of GIVING_DONATION_WRITE_ROUTE_KEYS) {
      expect(present).toContain(key);
    }
    const setup = await createFreshSetup("read_only");
    const id = newId();
    const bodies: Record<string, unknown> = {
      "/v1/giving/donations/refund": { communitySlug: setup.slug, id, amountCents: 100 },
      "/v1/giving/donations/resend-receipt": { communitySlug: setup.slug, id },
      "/v1/giving/donations/delete": { communitySlug: setup.slug, ids: [id] },
      "/v1/giving/recurring/cancel": { communitySlug: setup.slug, recurringId: id },
      "/v1/giving/donations/add": {
        communitySlug: setup.slug,
        id,
        campaignId: id,
        amountCents: 100,
        method: "cash",
        receivedOn: "2026-01-01",
        donor: { kind: "none" },
        anonymous: false,
        note: null,
        emailReceipt: false,
        confirmDuplicate: false,
      },
      "/v1/giving/donations/link": { communitySlug: setup.slug, id, personId: null },
      "/v1/giving/statement/send": {
        communitySlug: setup.slug,
        donationId: id,
        financialYear: 2026,
      },
      "/v1/giving/statements/start": {
        communitySlug: setup.slug,
        financialYear: 2026,
        includeChanged: false,
      },
      "/v1/giving/statements/stop": { communitySlug: setup.slug },
      "/v1/giving/statements/settle": {
        communitySlug: setup.slug,
        financialYear: 2026,
        donationId: id,
        action: "mark_sent",
      },
    };
    for (const key of GIVING_DONATION_WRITE_ROUTE_KEYS) {
      const path = key.slice("POST ".length);
      const response = await post(path, bodies[path], setup.token);
      expect(response.status, path).toBe(402);
      expect(await response.text(), path).toBe("");
    }
  }, 30_000);

  it("refuses the community info save route with 402 and an empty body in the read_only state, before the files service", async () => {
    const setup = await createFreshSetup("read_only");
    const response = await post(
      "/v1/community-info/save",
      {
        communitySlug: setup.slug,
        version: null,
        siteTitle: "Guard parish",
        siteDescription: null,
        denomination: null,
        missionStatement: null,
        description: null,
        physicalAddress: null,
        mailingAddress: null,
        phone: null,
        emergencyPhone: null,
        fax: null,
        generalEmail: null,
        website: null,
        timeZone: "Australia/Sydney",
        logoFileId: null,
      },
      setup.token,
    );
    expect(response.status).toBe(402);
    expect(await response.text()).toBe("");
  }, 30_000);

  it("refuses the four mobile home write routes with 402 and an empty body in the read_only state, before the files service", async () => {
    const routes = productionRoutes(envFor(PORT), pem);
    const present = routes
      .filter((r) => (r as { billing?: string }).billing === "write")
      .map((r) => `${r.method} ${r.pattern}`);
    for (const key of MOBILE_HOME_WRITE_ROUTE_KEYS) {
      expect(present).toContain(key);
    }
    const setup = await createFreshSetup("read_only");
    const id = newId();
    const bodies: Record<string, unknown> = {
      "/v1/mobile-home/save": {
        tab: "navigation",
        communitySlug: setup.slug,
        version: null,
        navigation: [],
      },
      "/v1/mobile-home/posts/create": {
        communitySlug: setup.slug,
        title: "Synthetic post",
        text: "Synthetic",
        pictureFileId: null,
      },
      "/v1/mobile-home/posts/update": {
        communitySlug: setup.slug,
        id,
        title: "Synthetic post",
        text: "Synthetic",
        pictureFileId: null,
      },
      "/v1/mobile-home/posts/delete": { communitySlug: setup.slug, id },
    };
    for (const key of MOBILE_HOME_WRITE_ROUTE_KEYS) {
      const path = key.slice("POST ".length);
      const response = await post(path, bodies[path], setup.token);
      expect(response.status, path).toBe(402);
      expect(await response.text(), path).toBe("");
    }
  }, 30_000);

  it("refuses the six bulletin write routes with 402 and an empty body in the read_only state, before any S3 call", async () => {
    const routes = productionRoutes(envFor(PORT), pem);
    const present = routes
      .filter((r) => (r as { billing?: string }).billing === "write")
      .map((r) => `${r.method} ${r.pattern}`);
    for (const key of BULLETIN_WRITE_ROUTE_KEYS) {
      expect(present).toContain(key);
    }
    const setup = await createFreshSetup("read_only");
    const id = newId();
    const bodies: Record<string, unknown> = {
      "/v1/engagement/bulletins/save": {
        communitySlug: setup.slug,
        title: "Synthetic bulletin",
        kind: "text",
        html: "<p>Synthetic</p>",
        status: "draft",
        timeZone: "Australia/Sydney",
      },
      "/v1/engagement/bulletins/set-status": {
        communitySlug: setup.slug,
        id,
        status: "published",
        timeZone: "Australia/Sydney",
      },
      "/v1/engagement/bulletins/duplicate": { communitySlug: setup.slug, id },
      "/v1/engagement/bulletins/delete": { communitySlug: setup.slug, ids: [id] },
      "/v1/engagement/bulletins/restore": { communitySlug: setup.slug, id },
      "/v1/engagement/bulletins/delete-now": { communitySlug: setup.slug, id },
    };
    for (const [route, body] of Object.entries(bodies)) {
      const response = await post(route, body, setup.token);
      expect(response.status, route).toBe(402);
      expect(await response.text()).toBe("");
    }
  }, 30_000);

  it("refuses the three certification write routes with 402 and an empty body in the read_only state", async () => {
    const routes = productionRoutes(envFor(PORT), pem);
    const present = routes
      .filter((r) => (r as { billing?: string }).billing === "write")
      .map((r) => `${r.method} ${r.pattern}`);
    for (const key of CERTIFICATION_WRITE_ROUTE_KEYS) {
      expect(present).toContain(key);
    }
    const setup = await createFreshSetup("read_only");
    const id = newId();
    const bodies: Record<string, unknown> = {
      "/v1/certifications/status": {
        communitySlug: setup.slug,
        id,
        status: "PROCESSING",
        estimatedDays: 3,
      },
      "/v1/certifications/attach": { communitySlug: setup.slug, id, fileId: newId() },
      "/v1/certifications/delete": { communitySlug: setup.slug, id },
    };
    for (const [route, body] of Object.entries(bodies)) {
      const response = await post(route, body, setup.token);
      expect(response.status, route).toBe(402);
      expect(await response.text()).toBe("");
    }
  }, 30_000);

  it("refuses the seven records write routes with 402 and an empty body in the read_only state", async () => {
    const routes = productionRoutes(envFor(PORT), pem);
    const present = routes
      .filter((r) => (r as { billing?: string }).billing === "write")
      .map((r) => `${r.method} ${r.pattern}`);
    for (const key of RECORDS_WRITE_ROUTE_KEYS) {
      expect(present).toContain(key);
    }
    const setup = await createFreshSetup("read_only");
    const id = newId();
    const fields = { title: "Lease", dueDate: "2027-06-01", autoRenewal: false };
    const bodies: Record<string, unknown> = {
      "/v1/records/create": { communitySlug: setup.slug, ...fields },
      "/v1/records/update": {
        communitySlug: setup.slug,
        ...fields,
        id,
        version: 1,
        state: "open",
      },
      "/v1/records/delete": { communitySlug: setup.slug, id },
      "/v1/records/restore": { communitySlug: setup.slug, id },
      "/v1/records/delete-now": { communitySlug: setup.slug, id },
      "/v1/records/documents/add": {
        communitySlug: setup.slug,
        recordId: id,
        files: [{ fileId: newId(), name: "a.pdf" }],
        noChildDetails: true,
      },
      "/v1/records/documents/remove": { communitySlug: setup.slug, id },
    };
    for (const [route, body] of Object.entries(bodies)) {
      const response = await post(route, body, setup.token);
      expect(response.status, route).toBe(402);
      expect(await response.text()).toBe("");
    }
    // The Deleted list is a read: a read-only community still sees it.
    const listed = await post(
      "/v1/records/deleted/list",
      { communitySlug: setup.slug },
      setup.token,
    );
    expect(listed.status).toBe(200);
  }, 30_000);

  it("refuses the eleven volunteers write routes with 402 and an empty body in the read_only state", async () => {
    const routes = productionRoutes(envFor(PORT), pem);
    const present = routes
      .filter((r) => (r as { billing?: string }).billing === "write")
      .map((r) => `${r.method} ${r.pattern}`);
    for (const key of VOLUNTEERS_WRITE_ROUTE_KEYS) {
      expect(present).toContain(key);
    }
    const setup = await createFreshSetup("read_only");
    const communitySlug = setup.slug;
    const id = newId();
    const fields = {
      birthDate: "1990-05-01",
      ministryAreas: ["hospitality"],
      roleTitle: "Morning tea",
      worksWithChildren: false,
    };
    const bodies: Record<string, unknown> = {
      "/v1/volunteers/create": {
        communitySlug,
        ...fields,
        fullName: "Alex Sample",
        email: "alex@example.com",
      },
      "/v1/volunteers/update": { communitySlug, ...fields, id, version: 1 },
      "/v1/volunteers/status": { communitySlug, id, status: "rejected" },
      "/v1/volunteers/delete": { communitySlug, id },
      "/v1/volunteers/restore": { communitySlug, id },
      "/v1/volunteers/delete-now": { communitySlug, id },
      "/v1/volunteers/identity-checked": { communitySlug, id, checked: true },
      "/v1/volunteers/checks/add": {
        communitySlug,
        volunteerId: id,
        kind: "police",
        result: "cleared",
        checkedOn: "2026-01-01",
        confirmed: true,
      },
      "/v1/volunteers/checks/remove": { communitySlug, id },
      "/v1/volunteers/documents/add": {
        communitySlug,
        volunteerId: id,
        files: [{ fileId: newId(), name: "a.pdf" }],
        noChildDetails: true,
      },
      "/v1/volunteers/documents/remove": { communitySlug, id },
    };
    expect(Object.keys(bodies)).toHaveLength(VOLUNTEERS_WRITE_ROUTE_KEYS.length);
    for (const [route, body] of Object.entries(bodies)) {
      const response = await post(route, body, setup.token);
      expect(response.status, route).toBe(402);
      expect(await response.text()).toBe("");
    }
    // The Deleted list is a read: a read-only community still sees it.
    const listed = await post(
      "/v1/volunteers/deleted/list",
      { communitySlug: setup.slug },
      setup.token,
    );
    expect(listed.status).toBe(200);
  }, 30_000);

  it("refuses the fifteen membership write routes with 402 and an empty body in the read_only state", async () => {
    const routes = productionRoutes(envFor(PORT), pem);
    const present = routes
      .filter((r) => (r as { billing?: string }).billing === "write")
      .map((r) => `${r.method} ${r.pattern}`);
    for (const key of MEMBERSHIP_WRITE_ROUTE_KEYS) {
      expect(present).toContain(key);
    }
    const setup = await createFreshSetup("read_only");
    const communitySlug = setup.slug;
    const id = newId();
    const term = { planId: id, startsOn: "2026-01-01" };
    const plan = {
      name: "Family",
      type: "annual",
      priceCents: 12000,
      partYearPrice: false,
      status: "published",
    };
    const bodies: Record<string, unknown> = {
      "/v1/memberships/create": { communitySlug, ...term, personId: id, status: "active" },
      "/v1/memberships/update": {
        communitySlug,
        ...term,
        id,
        version: 1,
        notes: null,
        emailsEnabled: true,
      },
      "/v1/memberships/renew": { communitySlug, id, version: 1, planId: id },
      "/v1/memberships/status": { communitySlug, id, status: "inactive" },
      "/v1/memberships/delete": { communitySlug, id },
      "/v1/memberships/plans/create": { communitySlug, ...plan },
      "/v1/memberships/plans/update": { communitySlug, ...plan, id, version: 1 },
      "/v1/memberships/plans/delete": { communitySlug, id },
      "/v1/memberships/emails/remove": { communitySlug, ids: [id] },
      "/v1/memberships/templates/save": {
        communitySlug,
        kind: "welcome",
        enabled: true,
        subject: "Subject",
        body: "Text",
      },
      "/v1/memberships/templates/test": { communitySlug, kind: "welcome" },
      "/v1/memberships/attention/resolve": { communitySlug, id, personId: id },
      "/v1/memberships/attention/remove": { communitySlug, id },
      "/v1/memberships/payments/refund": { communitySlug, id },
      "/v1/memberships/payments/cancel-repeat": { communitySlug, id },
      "/v1/memberships/settings/save": { communitySlug, pricesIncludeGst: false },
      "/v1/memberships/payments/resend-receipt": { communitySlug, id },
    };
    expect(Object.keys(bodies)).toHaveLength(MEMBERSHIP_WRITE_ROUTE_KEYS.length);
    for (const [route, body] of Object.entries(bodies)) {
      const response = await post(route, body, setup.token);
      expect(response.status, route).toBe(402);
      expect(await response.text()).toBe("");
    }
  }, 30_000);

  it("refuses the thirteen shop write routes with 402 and an empty body in the read_only state", async () => {
    const routes = productionRoutes(envFor(PORT), pem);
    const present = routes
      .filter((r) => (r as { billing?: string }).billing === "write")
      .map((r) => `${r.method} ${r.pattern}`);
    for (const key of SHOP_WRITE_ROUTE_KEYS) {
      expect(present).toContain(key);
    }
    const setup = await createFreshSetup("read_only");
    const communitySlug = setup.slug;
    const id = newId();
    const product = {
      name: "Candle",
      priceCents: 1500,
      featured: false,
      gstFree: false,
      status: "active",
    };
    const category = { name: "Books", colour: "blue" };
    const bodies: Record<string, unknown> = {
      "/v1/shop/products/create": { communitySlug, ...product },
      "/v1/shop/products/update": { communitySlug, ...product, id, version: 1 },
      "/v1/shop/products/delete": { communitySlug, id },
      "/v1/shop/categories/create": { communitySlug, ...category },
      "/v1/shop/categories/update": { communitySlug, ...category, id, version: 1 },
      "/v1/shop/categories/delete": { communitySlug, id },
      "/v1/shop/settings/save": { communitySlug, pickupText: null, pricesIncludeGst: false },
      "/v1/shop/orders/status": {
        communitySlug,
        id,
        version: 1,
        status: "ready",
        emailBuyer: true,
      },
      "/v1/shop/orders/refund": { communitySlug, id },
      "/v1/shop/orders/accept": { communitySlug, id },
      "/v1/shop/orders/delete": { communitySlug, id },
      "/v1/shop/orders/resend-receipt": { communitySlug, id },
      "/v1/shop/orders/alert/save": { communitySlug, on: true },
    };
    expect(Object.keys(bodies)).toHaveLength(SHOP_WRITE_ROUTE_KEYS.length);
    for (const [route, body] of Object.entries(bodies)) {
      const response = await post(route, body, setup.token);
      expect(response.status, route).toBe(402);
      expect(await response.text()).toBe("");
    }
  }, 30_000);

  it("enforces tenant and billing boundaries across two organisations in both orders (pin 15)", async () => {
    // Order (i): A read_only, B ok
    {
      const setupA = await createFreshSetup("read_only");
      const setupB = await createFreshSetup("ok");

      // Grant-holder of A writing to A -> 402, empty body
      const resAA = await post(
        "/v1/access/grants",
        { communitySlug: setupA.slug, userId: newId(), roleKey: "member" },
        setupA.token,
      );
      expect(resAA.status).toBe(402);
      expect(await resAA.text()).toBe("");

      // Grant-holder of B writing to B -> 200
      const subjectB = newId();
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: setupB.orgId, communityId: setupB.communityId }, (tx) =>
          addMember(tx, subjectB),
        ),
      );
      const resBB = await post(
        "/v1/access/grants",
        { communitySlug: setupB.slug, userId: subjectB, roleKey: "member" },
        setupB.token,
      );
      expect(resBB.status).toBe(200);

      // Grant-holder of B writing to A's community -> 403, empty body (pin 15)
      const resBA = await post(
        "/v1/access/grants",
        { communitySlug: setupA.slug, userId: newId(), roleKey: "member" },
        setupB.token,
      );
      expect(resBA.status).toBe(403);
      expect(await resBA.text()).toBe("");

      // Grant-holder of A writing to B's community -> 403, empty body
      const resAB = await post(
        "/v1/access/grants",
        { communitySlug: setupB.slug, userId: newId(), roleKey: "member" },
        setupA.token,
      );
      expect(resAB.status).toBe(403);
      expect(await resAB.text()).toBe("");
    }

    // Order (ii): A ok, B read_only
    {
      const setupA = await createFreshSetup("ok");
      const setupB = await createFreshSetup("read_only");

      // Grant-holder of A writing to A -> 200
      const subjectA = newId();
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: setupA.orgId, communityId: setupA.communityId }, (tx) =>
          addMember(tx, subjectA),
        ),
      );
      const resAA = await post(
        "/v1/access/grants",
        { communitySlug: setupA.slug, userId: subjectA, roleKey: "member" },
        setupA.token,
      );
      expect(resAA.status).toBe(200);

      // Grant-holder of B writing to B -> 402, empty body
      const resBB = await post(
        "/v1/access/grants",
        { communitySlug: setupB.slug, userId: newId(), roleKey: "member" },
        setupB.token,
      );
      expect(resBB.status).toBe(402);
      expect(await resBB.text()).toBe("");

      // Grant-holder of A writing to B's community -> 403, empty body (pin 15)
      const resAB = await post(
        "/v1/access/grants",
        { communitySlug: setupB.slug, userId: newId(), roleKey: "member" },
        setupA.token,
      );
      expect(resAB.status).toBe(403);
      expect(await resAB.text()).toBe("");

      // Grant-holder of B writing to A's community -> 403, empty body
      const resBA = await post(
        "/v1/access/grants",
        { communitySlug: setupA.slug, userId: newId(), roleKey: "member" },
        setupB.token,
      );
      expect(resBA.status).toBe(403);
      expect(await resBA.text()).toBe("");
    }
  }, 30_000);

  it("a suspended community refuses writes only for itself: a sibling writes, reads work, a stranger still gets 403, and billing read-only wins (spec D3, setting 10)", async () => {
    const setup = await createFreshSetup("ok");
    const second = await addSecondCommunity(setup);
    await suspendCommunity(setup);

    // A grant holder writing into the suspended community: 423, nothing written.
    const subject = newId();
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: setup.orgId, communityId: setup.communityId }, (tx) =>
        addMember(tx, subject),
      ),
    );
    const grantsBefore = await countGrants(setup);
    const refused = await post(
      "/v1/access/grants",
      { communitySlug: setup.slug, userId: subject, roleKey: "member" },
      setup.token,
    );
    expect(refused.status).toBe(423);
    expect(await refused.json()).toEqual({ error: "community_suspended" });
    expect(await countGrants(setup)).toBe(grantsBefore);

    // The same user writing to the organisation's other, active community succeeds.
    const subjectTwo = newId();
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: setup.orgId, communityId: second.communityId }, (tx) =>
        addMember(tx, subjectTwo),
      ),
    );
    const sibling = await post(
      "/v1/access/grants",
      { communitySlug: second.slug, userId: subjectTwo, roleKey: "member" },
      setup.token,
    );
    expect(sibling.status).toBe(200);

    // A read still works, and the capabilities say which community is suspended.
    const readSuspended = await post(
      "/v1/access/capabilities",
      { communitySlug: setup.slug },
      setup.token,
    );
    expect(readSuspended.status).toBe(200);
    expect(((await readSuspended.json()) as { suspended: boolean }).suspended).toBe(true);
    const readSibling = await post(
      "/v1/access/capabilities",
      { communitySlug: second.slug },
      setup.token,
    );
    expect(readSibling.status).toBe(200);
    expect(((await readSibling.json()) as { suspended: boolean }).suspended).toBe(false);

    // A stranger gets the normal 403, never 423, and learns nothing about the suspension.
    counter += 1;
    const stranger = await signIn(`stranger-susp${counter}@example.test`);
    const strangerWrite = await post(
      "/v1/access/grants",
      { communitySlug: setup.slug, userId: newId(), roleKey: "member" },
      stranger.accessToken,
    );
    expect(strangerWrite.status).toBe(403);
    expect(await strangerWrite.text()).toBe("");
    const strangerRead = await post(
      "/v1/access/capabilities",
      { communitySlug: setup.slug },
      stranger.accessToken,
    );
    expect(strangerRead.status).toBe(403);
    expect(await strangerRead.text()).toBe("");

    // Billing read-only and suspended together: 402 first.
    const both = await createFreshSetup("read_only");
    await suspendCommunity(both);
    const bothWrite = await post(
      "/v1/access/grants",
      { communitySlug: both.slug, userId: newId(), roleKey: "member" },
      both.token,
    );
    expect(bothWrite.status).toBe(402);
    expect(await bothWrite.text()).toBe("");

    // Unsuspended, the same write goes through.
    await platform`
      update platform.communities set suspended_at = null, suspended_reason = null
      where id = ${setup.communityId}::uuid
    `;
    const resumed = await post(
      "/v1/access/grants",
      { communitySlug: setup.slug, userId: subject, roleKey: "member" },
      setup.token,
    );
    expect(resumed.status).toBe(200);
  }, 60_000);

  it("answers stranger in read_only with the same 403 and audit count as in ok without reading billing", async () => {
    counter += 1;
    const strangerSession = await signIn(`stranger${counter}@example.test`);

    async function countAuditDenied(setup: OrgSetup): Promise<number> {
      return withAppTransaction(
        app,
        { orgId: setup.orgId, communityId: setup.communityId },
        async (tx) => {
          const rows = await tx<{ n: number }[]>`
              select count(*)::int as n
              from app.audit_events
              where action = 'access.permission.denied'
            `;
          return rows[0]!.n;
        },
      );
    }

    // 1. Stranger against ok organisation
    const setupOk = await createFreshSetup("ok");
    const auditBeforeOk = await countAuditDenied(setupOk);
    billingSpy.mockClear();

    const resOk = await post(
      "/v1/access/grants",
      { communitySlug: setupOk.slug, userId: newId(), roleKey: "member" },
      strangerSession.accessToken,
    );
    expect(resOk.status).toBe(403);
    expect(await resOk.text()).toBe("");
    const auditAfterOk = await countAuditDenied(setupOk);
    const auditDeltaOk = auditAfterOk - auditBeforeOk;
    expect(auditDeltaOk).toBe(1);
    expect(billingSpy).not.toHaveBeenCalled();

    // 2. Stranger against read_only organisation
    const setupRo = await createFreshSetup("read_only");
    const auditBeforeRo = await countAuditDenied(setupRo);
    billingSpy.mockClear();

    const resRo = await post(
      "/v1/access/grants",
      { communitySlug: setupRo.slug, userId: newId(), roleKey: "member" },
      strangerSession.accessToken,
    );
    expect(resRo.status).toBe(resOk.status);
    expect(await resRo.text()).toBe("");
    const auditAfterRo = await countAuditDenied(setupRo);
    const auditDeltaRo = auditAfterRo - auditBeforeRo;
    expect(auditDeltaRo).toBe(auditDeltaOk);
    expect(billingSpy).not.toHaveBeenCalled();
  }, 30_000);

  it("treats a deactivated member in read_only A as holding nothing (403 without reading billing) while keeping access in B", async () => {
    const setupA = await createFreshSetup("read_only");
    const setupB = await createFreshSetup("ok");
    counter += 1;
    const shared = await signIn(`deact-guard-${counter}@example.test`);

    await withRequest({ requestId: REQUEST_ID }, async () => {
      await withAppTransaction(
        app,
        { orgId: setupA.orgId, communityId: setupA.communityId },
        async (tx) => {
          await addMember(tx, shared.userId);
          await grantRole(tx, {
            now,
            userId: shared.userId,
            roleKey: "org_admin",
            customRoleId: null,
            actorUserId: setupA.ownerUserId,
          });
          await tx`
          update app.organisation_members
          set status = 'deactivated'
          where org_id = current_setting('app.org_id')::uuid
            and user_id = ${shared.userId}::uuid
        `;
        },
      );
      await withAppTransaction(
        app,
        { orgId: setupB.orgId, communityId: setupB.communityId },
        async (tx) => {
          await addMember(tx, shared.userId);
          await grantRole(tx, {
            now,
            userId: shared.userId,
            roleKey: "org_admin",
            customRoleId: null,
            actorUserId: setupB.ownerUserId,
          });
        },
      );
    });

    billingSpy.mockClear();
    const resA = await post(
      "/v1/access/grants",
      { communitySlug: setupA.slug, userId: newId(), roleKey: "member" },
      shared.accessToken,
    );
    expect(resA.status).toBe(403);
    expect(await resA.text()).toBe("");
    expect(billingSpy).not.toHaveBeenCalled();

    const targetB = newId();
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: setupB.orgId, communityId: setupB.communityId }, (tx) =>
        addMember(tx, targetB),
      ),
    );
    const resB = await post(
      "/v1/access/grants",
      { communitySlug: setupB.slug, userId: targetB, roleKey: "member" },
      shared.accessToken,
    );
    expect(resB.status).toBe(200);
  }, 30_000);
});
