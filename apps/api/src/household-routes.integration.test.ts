import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner, createCustomRole, grantRole } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import { readHouseholdResponse } from "@community-hub/contracts/households";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { signInWithTotpInProcess } from "./test-support/second-factor.js";
import { withRequest } from "@community-hub/kernel";
import {
  addMinor,
  createHousehold,
  createLifeEvent,
  createPerson,
  linkGuardian,
  moveAdult,
  openMinorField,
} from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { householdRoutes, type HouseholdLog } from "./household-routes.js";
import { startServer } from "./server.js";

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

const API_HOSTNAME = "au.api.example.test";
const PORT = 18476;
const REQUEST_ID = "99999999-9999-4999-8999-999999999999";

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

function envFor(port: number): ServiceEnv {
  const read = readServiceEnv(
    {
      PORT: String(port),
      PGPORT: "5432",
      AWS_REGION: "ap-southeast-2",
      NODE_ENV: "test",
      COMMUNITY_HUB_ENVIRONMENT: "staging",
      API_HOSTNAME,
      AUTH_HOSTNAME: "auth.au.example.test",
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
      APP_SECRET_ARN: [
        "arn",
        "aws",
        "secretsmanager",
        "ap-southeast-2",
        ["12", "34", "56", "78", "90", "12"].join(""),
        "secret:app",
      ].join(":"),
      IDENTITY_SECRET_ARN: [
        "arn",
        "aws",
        "secretsmanager",
        "ap-southeast-2",
        ["12", "34", "56", "78", "90", "12"].join(""),
        "secret:identity",
      ].join(":"),
      PLATFORM_SECRET_ARN: [
        "arn",
        "aws",
        "secretsmanager",
        "ap-southeast-2",
        ["12", "34", "56", "78", "90", "12"].join(""),
        "secret:platform",
      ].join(":"),
    },
    pem,
  );
  if (!read.ok) {
    throw new Error("synthetic env");
  }
  return read.env;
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

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("household routes real-database integration (finding 4)", () => {
  const now = new Date("2026-11-01T12:00:00Z");
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let secondApp: ReturnType<typeof createPlaintextAppSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let server: Server;
  const userIds: string[] = [];

  const orgIdA = newId();
  const orgIdB = newId();
  const communityIdA1 = newId();
  const communityIdA2 = newId();
  const communityIdB1 = newId();

  const slugA1 = `comm-a1-${newId().slice(-8)}`;
  const slugA2 = `comm-a2-${newId().slice(-8)}`;
  const slugB1 = `comm-b1-${newId().slice(-8)}`;

  let ownerA1Token: string;
  let ownerA2Token: string;
  let ownerB1Token: string;
  let viewOnlyToken: string;
  let restrictedOnlyToken: string;
  let manageOnlyToken: string;
  // An org_admin: people.view, people.manage and people.restricted.read, and not a Community Admin.
  let orgAdminToken: string;

  let householdA1Id: string;
  let minorCharlieId: string;
  let minorDaisyId: string;
  let adultAliceId: string;
  let adultBobId: string;
  let guardianLinkId: string;

  let householdA1SecondId: string;
  let adultEvanId: string;
  let adultFionaId: string;
  let minorGeorgeId: string;
  let guardianLinkGeorgeId: string;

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
    userIds.push(session.userId);
    return session;
  }

  beforeAll(async () => {
    const runtime = loadRuntime();
    identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    secondApp = createPlaintextAppSql(roleUrl(runtime, "app"));
    kms = createLocalKmsPort();
    await identity`delete from identity.identity_keys`;

    const env = envFor(PORT);
    const routes = householdRoutes({
      checkout,
      kms,
      keyArn: KEY_ARN,
      now: () => now,
      apiHostname: API_HOSTNAME,
      files: undefined,
      log: (() => undefined) as HouseholdLog,
      guardLog: () => undefined,
    });

    server = startServer({
      env,
      routes,
    });

    await new Promise<void>((resolve, reject) => {
      if (server.listening) {
        resolve();
        return;
      }
      server.once("listening", () => resolve());
      server.once("error", reject);
    });

    // 1. Setup organisations and communities in platform
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values
          (${orgIdA}::uuid, ${`org-a-${newId().slice(-8)}`}, 'au', 'implicit'),
          (${orgIdB}::uuid, ${`org-b-${newId().slice(-8)}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values
          (${communityIdA1}::uuid, ${orgIdA}::uuid, ${slugA1}, 'au'),
          (${communityIdA2}::uuid, ${orgIdA}::uuid, ${slugA2}, 'au'),
          (${communityIdB1}::uuid, ${orgIdB}::uuid, ${slugB1}, 'au')
      `;
    });

    // 2. Setup plans and entitlements for both organisations
    const planKey = `synth_plan_${orgIdA.slice(-8)}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: [
        { key: "people.directory", limit: null },
        { key: "people.households", limit: null },
      ],
    });
    await assignPlan(platform, { organisationId: orgIdA, planKey, now });
    await assignPlan(platform, { organisationId: orgIdB, planKey, now });

    const cusA = `cus_${newId().replaceAll("-", "")}`;
    const subA = `sub_${newId().replaceAll("-", "")}`;
    const cusB = `cus_${newId().replaceAll("-", "")}`;
    const subB = `sub_${newId().replaceAll("-", "")}`;

    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values
        (${orgIdA}::uuid, 'self_serve', ${cusA}, ${subA}, 'active'),
        (${orgIdB}::uuid, 'self_serve', ${cusB}, ${subB}, 'active')
    `;

    // 3. Setup Users and Grants
    // Owner A1
    const ownerA1Session = await signIn(`owner-a1-${orgIdA.slice(-8)}@example.test`);
    ownerA1Token = ownerA1Session.accessToken;
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: orgIdA, communityId: communityIdA1 }, (tx) =>
        bootstrapOwner(tx, {
          now,
          userId: ownerA1Session.userId,
          actorUserId: ownerA1Session.userId,
        }),
      ),
    );

    // View-only user in Community A1
    const viewOnlySession = await signIn(`view-only-${orgIdA.slice(-8)}@example.test`);
    viewOnlyToken = viewOnlySession.accessToken;
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: orgIdA, communityId: communityIdA1 }, async (tx) => {
        const role = await createCustomRole(tx, {
          now,
          key: "people_viewer",
          name: "People Viewer",
          description: "Can view people",
          permissions: ["people.view"],
          actorUserId: ownerA1Session.userId,
        });
        await addMember(tx, viewOnlySession.userId);
        await grantRole(tx, {
          now,
          userId: viewOnlySession.userId,
          roleKey: null,
          customRoleId: role.customRoleId,
          actorUserId: ownerA1Session.userId,
        });
      }),
    );

    // Restricted-only user in Community A1
    const restrictedOnlySession = await signIn(`restricted-only-${orgIdA.slice(-8)}@example.test`);
    restrictedOnlyToken = restrictedOnlySession.accessToken;
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: orgIdA, communityId: communityIdA1 }, async (tx) => {
        const role = await createCustomRole(tx, {
          now,
          key: "people_safeguarder",
          name: "People Safeguarder",
          description: "Can read restricted people",
          permissions: ["people.restricted.read"],
          actorUserId: ownerA1Session.userId,
        });
        await addMember(tx, restrictedOnlySession.userId);
        await grantRole(tx, {
          now,
          userId: restrictedOnlySession.userId,
          roleKey: null,
          customRoleId: role.customRoleId,
          actorUserId: ownerA1Session.userId,
        });
      }),
    );

    // Manage-only user in Community A1 (lacks people.restricted.read)
    const manageOnlySession = await signIn(`manage-only-${orgIdA.slice(-8)}@example.test`);
    manageOnlyToken = manageOnlySession.accessToken;
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: orgIdA, communityId: communityIdA1 }, async (tx) => {
        const role = await createCustomRole(tx, {
          now,
          key: "people_manager",
          name: "People Manager",
          description: "Can view and manage people",
          permissions: ["people.view", "people.manage"],
          actorUserId: ownerA1Session.userId,
        });
        await addMember(tx, manageOnlySession.userId);
        await grantRole(tx, {
          now,
          userId: manageOnlySession.userId,
          roleKey: null,
          customRoleId: role.customRoleId,
          actorUserId: ownerA1Session.userId,
        });
      }),
    );

    // An organisation admin with no community_admin grant
    const orgAdminSession = await signIn(`org-admin-${orgIdA.slice(-8)}@example.test`);
    orgAdminToken = orgAdminSession.accessToken;
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: orgIdA, communityId: communityIdA1 }, async (tx) => {
        await addMember(tx, orgAdminSession.userId);
        await grantRole(tx, {
          now,
          userId: orgAdminSession.userId,
          roleKey: "org_admin",
          customRoleId: null,
          actorUserId: ownerA1Session.userId,
        });
      }),
    );

    // Owner A2 (admin in Community A2)
    const ownerA2Session = await signIn(`owner-a2-${orgIdA.slice(-8)}@example.test`);
    ownerA2Token = ownerA2Session.accessToken;
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: orgIdA, communityId: communityIdA2 }, async (tx) => {
        await addMember(tx, ownerA2Session.userId);
        await grantRole(tx, {
          now,
          userId: ownerA2Session.userId,
          roleKey: "community_admin",
          customRoleId: null,
          actorUserId: ownerA1Session.userId,
        });
      }),
    );

    // Owner B1
    const ownerB1Session = await signIn(`owner-b1-${orgIdB.slice(-8)}@example.test`);
    ownerB1Token = ownerB1Session.accessToken;
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: orgIdB, communityId: communityIdB1 }, (tx) =>
        bootstrapOwner(tx, {
          now,
          userId: ownerB1Session.userId,
          actorUserId: ownerB1Session.userId,
        }),
      ),
    );

    // 4. Populate household with 2 adults and 2 minors in Community A1
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: orgIdA, communityId: communityIdA1 }, async (tx) => {
        const adult1 = await createPerson(tx, kms, KEY_ARN, {
          now,
          declaredAdult: true,
          householdId: null,
          dateOfBirth: "1990-01-01",
          givenName: "Alice",
          familyName: "Smith",
          email: "alice.smith@example.test",
          phone: "+61400000001",
          actorUserId: ownerA1Session.userId,
        });
        adultAliceId = adult1.personId;

        const adult2 = await createPerson(tx, kms, KEY_ARN, {
          now,
          declaredAdult: true,
          householdId: null,
          dateOfBirth: "1988-03-03",
          givenName: "Bob",
          familyName: "Smith",
          email: "bob.smith@example.test",
          phone: "+61400000002",
          actorUserId: ownerA1Session.userId,
        });
        adultBobId = adult2.personId;

        const hh = await createHousehold(tx, kms, KEY_ARN, {
          now,
          label: "The Smiths",
          actorUserId: ownerA1Session.userId,
        });
        householdA1Id = hh.householdId;

        await moveAdult(tx, {
          personId: adultAliceId,
          householdId: householdA1Id,
          version: 1,
          actorUserId: ownerA1Session.userId,
        });

        await moveAdult(tx, {
          personId: adultBobId,
          householdId: householdA1Id,
          version: 1,
          actorUserId: ownerA1Session.userId,
        });

        const minor1 = await addMinor(tx, kms, KEY_ARN, {
          now,
          householdId: householdA1Id,
          givenName: "Charlie",
          familyName: "Smith",
          dateOfBirth: "2015-03-12",
          guardianId: adultAliceId,
          actorUserId: ownerA1Session.userId,
        });
        minorCharlieId = minor1.personId;

        const minor2 = await addMinor(tx, kms, KEY_ARN, {
          now,
          householdId: householdA1Id,
          givenName: "Daisy",
          familyName: "Smith",
          dateOfBirth: "2017-08-25",
          guardianId: adultBobId,
          actorUserId: ownerA1Session.userId,
        });
        minorDaisyId = minor2.personId;

        const link = await linkGuardian(tx, {
          now,
          householdId: householdA1Id,
          guardianPersonId: adultBobId,
          childPersonId: minorCharlieId,
          consent: true,
          pickup: true,
          view: true,
          manage: false,
          actorUserId: ownerA1Session.userId,
        });
        guardianLinkId = link.linkId;

        // Second household in Community A1: The Johnsons
        const adult3 = await createPerson(tx, kms, KEY_ARN, {
          now,
          declaredAdult: true,
          householdId: null,
          dateOfBirth: "1992-05-15",
          givenName: "Evan",
          familyName: "Johnson",
          email: "evan.johnson@example.test",
          phone: "+61400000003",
          actorUserId: ownerA1Session.userId,
        });
        adultEvanId = adult3.personId;

        const adult4 = await createPerson(tx, kms, KEY_ARN, {
          now,
          declaredAdult: true,
          householdId: null,
          dateOfBirth: "1994-07-20",
          givenName: "Fiona",
          familyName: "Johnson",
          email: "fiona.johnson@example.test",
          phone: "+61400000004",
          actorUserId: ownerA1Session.userId,
        });
        adultFionaId = adult4.personId;

        const hh2 = await createHousehold(tx, kms, KEY_ARN, {
          now,
          label: "The Johnsons",
          actorUserId: ownerA1Session.userId,
        });
        householdA1SecondId = hh2.householdId;

        await moveAdult(tx, {
          personId: adultEvanId,
          householdId: householdA1SecondId,
          version: 1,
          actorUserId: ownerA1Session.userId,
        });

        await moveAdult(tx, {
          personId: adultFionaId,
          householdId: householdA1SecondId,
          version: 1,
          actorUserId: ownerA1Session.userId,
        });

        const minor3 = await addMinor(tx, kms, KEY_ARN, {
          now,
          householdId: householdA1SecondId,
          givenName: "George",
          familyName: "Johnson",
          dateOfBirth: "2018-11-30",
          guardianId: adultEvanId,
          actorUserId: ownerA1Session.userId,
        });
        minorGeorgeId = minor3.personId;

        const linkGeorge = await linkGuardian(tx, {
          now,
          householdId: householdA1SecondId,
          guardianPersonId: adultFionaId,
          childPersonId: minorGeorgeId,
          consent: true,
          pickup: false,
          view: true,
          manage: false,
          actorUserId: ownerA1Session.userId,
        });
        guardianLinkGeorgeId = linkGeorge.linkId;
      }),
    );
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
    await secondApp.end({ timeout: 1 });
  });

  it("redacts all minor identity data in raw response bytes for people.view-only caller (pin 9)", async () => {
    // 1. Read route: caller holding only people.view
    const resRead = await post(
      "/v1/households/read",
      { communitySlug: slugA1, householdId: householdA1Id },
      viewOnlyToken,
    );
    expect(resRead.status).toBe(200);

    const rawReadBytes = await resRead.text();
    // Prove NO minor name, date of birth, person ID, guardian link ID, or minor-derived household label exists
    expect(rawReadBytes).not.toContain("Charlie");
    expect(rawReadBytes).not.toContain("Daisy");
    expect(rawReadBytes).not.toContain("2015-03-12");
    expect(rawReadBytes).not.toContain("2017-08-25");
    expect(rawReadBytes).not.toContain(minorCharlieId);
    expect(rawReadBytes).not.toContain(minorDaisyId);
    expect(rawReadBytes).not.toContain(guardianLinkId);

    const parsedRead = JSON.parse(rawReadBytes) as {
      householdId: string;
      label: string | null;
      adults: Array<{ personId: string; givenName: string; familyName: string }>;
      guardians?: unknown[];
      minors?: unknown;
    };
    expect(parsedRead.householdId).toBe(householdA1Id);
    expect(parsedRead.label).toBeNull();
    expect(parsedRead.adults).toHaveLength(2);
    expect(parsedRead.guardians).toEqual([]);
    expect(parsedRead.minors).toEqual({ childCount: 2 });

    // 2. List route: caller holding only people.view
    const resList = await post("/v1/households/list", { communitySlug: slugA1 }, viewOnlyToken);
    expect(resList.status).toBe(200);

    const rawListBytes = await resList.text();
    expect(rawListBytes).not.toContain("Charlie");
    expect(rawListBytes).not.toContain("Daisy");
    expect(rawListBytes).not.toContain(minorCharlieId);
    expect(rawListBytes).not.toContain(minorDaisyId);

    const parsedList = JSON.parse(rawListBytes) as {
      items: Array<{ householdId: string; label: string | null; adultCount: number }>;
    };
    const foundItem = parsedList.items.find((item) => item.householdId === householdA1Id);
    expect(foundItem).toBeDefined();
    expect(foundItem?.label).toBeNull();
    expect(foundItem?.adultCount).toBe(2);
  });

  it("pin 73: the household read gives a Community Admin each child as an id and a label, and a caller holding people.restricted.read a count (pin 9, 11)", async () => {
    type Read = {
      householdId: string;
      label: string | null;
      adults: Array<{ personId: string }>;
      minors: {
        childCount: number;
        children?: Array<{ personId: string; label: string }>;
      };
      guardians: Array<{
        linkId: string;
        guardianId: string;
        childId: string;
        child?: { personId: string; label: string };
      }>;
    };
    const forbiddenInEveryAnswer = [
      "Charlie",
      "Daisy",
      "2015-03-12",
      "2017-08-25",
      "ageBasis",
      "birthdayMd",
    ];

    // A safeguarding officer: holds people.restricted.read and is not a Community Admin.
    const resRestricted = await post(
      "/v1/households/read",
      { communitySlug: slugA1, householdId: householdA1Id },
      restrictedOnlyToken,
    );
    expect(resRestricted.status).toBe(200);
    const rawRestrictedBytes = await resRestricted.text();
    const restricted = JSON.parse(rawRestrictedBytes) as Read;
    // The adult-level label is read as before; a child is only a number.
    expect(restricted.label).toBe("The Smiths");
    expect(restricted.minors).toEqual({ childCount: 2 });
    expect(restricted.guardians).toEqual([]);
    for (const forbidden of [
      ...forbiddenInEveryAnswer,
      minorCharlieId,
      minorDaisyId,
      guardianLinkId,
      "Child ",
    ]) {
      expect(rawRestrictedBytes).not.toContain(forbidden);
    }

    // The bootstrap owner holds the community_admin role in this community.
    const resOwner = await post(
      "/v1/households/read",
      { communitySlug: slugA1, householdId: householdA1Id },
      ownerA1Token,
    );
    expect(resOwner.status).toBe(200);
    const rawOwnerBytes = await resOwner.text();
    const owner = JSON.parse(rawOwnerBytes) as Read;
    expect(owner.label).toBe("The Smiths");
    expect(owner.minors.childCount).toBe(2);
    const children = owner.minors.children ?? [];
    // Two children created in one millisecond may be numbered either way round: compare as sets.
    expect(children.map((child) => child.personId).sort()).toEqual(
      [minorCharlieId, minorDaisyId].sort(),
    );
    expect(children.map((child) => child.label).sort()).toEqual(["Child 1", "Child 2"]);
    // A Community Admin's child is an id, a label and the version a child action sends back (spec
    // Version, added by family-records-children task 5). Nothing else.
    for (const child of children) {
      expect(Object.keys(child).sort()).toEqual(["label", "personId", "version"]);
    }
    // Each guardian link names its child as the same id and label (the three links of the fixture).
    expect(owner.guardians).toHaveLength(3);
    const labelOf = new Map(children.map((child) => [child.personId, child.label]));
    for (const link of owner.guardians) {
      expect(link.child).toEqual({ personId: link.childId, label: labelOf.get(link.childId) });
    }
    // Not even the Community Admin's household read carries a name or a date of birth.
    for (const forbidden of forbiddenInEveryAnswer) {
      expect(rawOwnerBytes).not.toContain(forbidden);
    }
  });

  it("enforces tenant and community isolation: cross-org and cross-community ids give identical empty 404 to absent ids (pin 12)", async () => {
    const absentId = newId();

    // 1. Read route (/v1/households/read)
    // Same community, absent id -> 404 empty body
    const resAbsentRead = await post(
      "/v1/households/read",
      { communitySlug: slugA1, householdId: absentId },
      ownerA1Token,
    );
    expect(resAbsentRead.status).toBe(404);
    expect(await resAbsentRead.text()).toBe("");

    // Same org, different community (Community A2 caller reading Community A1 household) -> identical empty 404
    const resCrossCommRead = await post(
      "/v1/households/read",
      { communitySlug: slugA2, householdId: householdA1Id },
      ownerA2Token,
    );
    expect(resCrossCommRead.status).toBe(404);
    expect(await resCrossCommRead.text()).toBe("");

    // Different org (Org B caller reading Org A household) -> identical empty 404
    const resCrossOrgRead = await post(
      "/v1/households/read",
      { communitySlug: slugB1, householdId: householdA1Id },
      ownerB1Token,
    );
    expect(resCrossOrgRead.status).toBe(404);
    expect(await resCrossOrgRead.text()).toBe("");

    // 2. Rename route (/v1/households/rename)
    const resAbsentRename = await post(
      "/v1/households/rename",
      { communitySlug: slugA1, householdId: absentId, version: 1, label: "New" },
      ownerA1Token,
    );
    expect(resAbsentRename.status).toBe(404);
    expect(await resAbsentRename.text()).toBe("");

    const resCrossCommRename = await post(
      "/v1/households/rename",
      { communitySlug: slugA2, householdId: householdA1Id, version: 1, label: "New" },
      ownerA2Token,
    );
    expect(resCrossCommRename.status).toBe(404);
    expect(await resCrossCommRename.text()).toBe("");

    const resCrossOrgRename = await post(
      "/v1/households/rename",
      { communitySlug: slugB1, householdId: householdA1Id, version: 1, label: "New" },
      ownerB1Token,
    );
    expect(resCrossOrgRename.status).toBe(404);
    expect(await resCrossOrgRename.text()).toBe("");

    // 3. Move adult route (/v1/households/members/move-adult)
    const resAbsentMove = await post(
      "/v1/households/members/move-adult",
      { communitySlug: slugA1, householdId: absentId, personId: adultAliceId, version: 1 },
      ownerA1Token,
    );
    expect(resAbsentMove.status).toBe(404);
    expect(await resAbsentMove.text()).toBe("");

    const resCrossCommMove = await post(
      "/v1/households/members/move-adult",
      { communitySlug: slugA2, householdId: householdA1Id, personId: adultAliceId, version: 1 },
      ownerA2Token,
    );
    expect(resCrossCommMove.status).toBe(404);
    expect(await resCrossCommMove.text()).toBe("");

    const resCrossOrgMove = await post(
      "/v1/households/members/move-adult",
      { communitySlug: slugB1, householdId: householdA1Id, personId: adultAliceId, version: 1 },
      ownerB1Token,
    );
    expect(resCrossOrgMove.status).toBe(404);
    expect(await resCrossOrgMove.text()).toBe("");

    // 4. Add minor route (/v1/households/members/add-minor)
    const resAbsentAddMinor = await post(
      "/v1/households/members/add-minor",
      {
        communitySlug: slugA1,
        householdId: absentId,
        givenName: "Eva",
        familyName: "Smith",
        dateOfBirth: "2019-01-01",
        guardianId: adultAliceId,
      },
      ownerA1Token,
    );
    expect(resAbsentAddMinor.status).toBe(404);
    expect(await resAbsentAddMinor.text()).toBe("");

    const resCrossCommAddMinor = await post(
      "/v1/households/members/add-minor",
      {
        communitySlug: slugA2,
        householdId: householdA1Id,
        givenName: "Eva",
        familyName: "Smith",
        dateOfBirth: "2019-01-01",
        guardianId: adultAliceId,
      },
      ownerA2Token,
    );
    expect(resCrossCommAddMinor.status).toBe(404);
    expect(await resCrossCommAddMinor.text()).toBe("");

    const resCrossOrgAddMinor = await post(
      "/v1/households/members/add-minor",
      {
        communitySlug: slugB1,
        householdId: householdA1Id,
        givenName: "Eva",
        familyName: "Smith",
        dateOfBirth: "2019-01-01",
        guardianId: adultAliceId,
      },
      ownerB1Token,
    );
    expect(resCrossOrgAddMinor.status).toBe(404);
    expect(await resCrossOrgAddMinor.text()).toBe("");

    // 5. Link guardian route (/v1/households/guardians/link)
    const resAbsentLink = await post(
      "/v1/households/guardians/link",
      {
        communitySlug: slugA1,
        householdId: absentId,
        guardianId: adultAliceId,
        childId: minorCharlieId,
      },
      ownerA1Token,
    );
    expect(resAbsentLink.status).toBe(404);
    expect(await resAbsentLink.text()).toBe("");

    const resCrossCommLink = await post(
      "/v1/households/guardians/link",
      {
        communitySlug: slugA2,
        householdId: householdA1Id,
        guardianId: adultAliceId,
        childId: minorCharlieId,
      },
      ownerA2Token,
    );
    expect(resCrossCommLink.status).toBe(404);
    expect(await resCrossCommLink.text()).toBe("");

    const resCrossOrgLink = await post(
      "/v1/households/guardians/link",
      {
        communitySlug: slugB1,
        householdId: householdA1Id,
        guardianId: adultAliceId,
        childId: minorCharlieId,
      },
      ownerB1Token,
    );
    expect(resCrossOrgLink.status).toBe(404);
    expect(await resCrossOrgLink.text()).toBe("");

    // 6. Unlink guardian route (/v1/households/guardians/unlink)
    const resAbsentUnlink = await post(
      "/v1/households/guardians/unlink",
      { communitySlug: slugA1, householdId: absentId, linkId: guardianLinkId },
      ownerA1Token,
    );
    expect(resAbsentUnlink.status).toBe(404);
    expect(await resAbsentUnlink.text()).toBe("");

    const resCrossCommUnlink = await post(
      "/v1/households/guardians/unlink",
      { communitySlug: slugA2, householdId: householdA1Id, linkId: guardianLinkId },
      ownerA2Token,
    );
    expect(resCrossCommUnlink.status).toBe(404);
    expect(await resCrossCommUnlink.text()).toBe("");

    const resCrossOrgUnlink = await post(
      "/v1/households/guardians/unlink",
      { communitySlug: slugB1, householdId: householdA1Id, linkId: guardianLinkId },
      ownerB1Token,
    );
    expect(resCrossOrgUnlink.status).toBe(404);
    expect(await resCrossOrgUnlink.text()).toBe("");
  });

  it("rolls back atomic writes on error and commits permission denial audits (finding H1)", async () => {
    // Second connection counts before test
    const scopeA1 = { orgId: orgIdA, communityId: communityIdA1 };
    const getCounts = async () => {
      return withAppTransaction(secondApp, scopeA1, async (tx) => {
        const [persons] = await tx<
          { count: number }[]
        >`select count(*)::int as count from app.persons`;
        const [links] = await tx<
          { count: number }[]
        >`select count(*)::int as count from app.guardian_links`;
        const [activity] = await tx<
          { count: number }[]
        >`select count(*)::int as count from app.person_activity`;
        const [audit] = await tx<
          { count: number }[]
        >`select count(*)::int as count from app.audit_events`;
        const [hh] = await tx<
          { version: number }[]
        >`select version from app.households where id = ${householdA1Id}::uuid`;
        return {
          persons: persons!.count,
          links: links!.count,
          activity: activity!.count,
          audit: audit!.count,
          hhVersion: hh!.version,
        };
      });
    };

    const initial = await getCounts();
    expect(initial.persons).toBe(7);
    expect(initial.links).toBe(5);
    expect(initial.hhVersion).toBe(1);

    // 1. add-minor: guardian is a minor -> 400, no orphan minor row or link or audit
    const resMinorAsGuardian = await post(
      "/v1/households/members/add-minor",
      {
        communitySlug: slugA1,
        householdId: householdA1Id,
        givenName: "OrphanMinor",
        familyName: "Smith",
        dateOfBirth: "2020-01-01",
        guardianId: minorCharlieId,
      },
      ownerA1Token,
    );
    expect(resMinorAsGuardian.status).toBe(400);
    expect(await resMinorAsGuardian.text()).toBe("");

    const afterMinorAsGuardian = await getCounts();
    expect(afterMinorAsGuardian.persons).toBe(initial.persons);
    expect(afterMinorAsGuardian.links).toBe(initial.links);
    expect(afterMinorAsGuardian.activity).toBe(initial.activity);
    expect(afterMinorAsGuardian.audit).toBe(initial.audit);

    // 2. add-minor: guardian not in household -> 404, no rows written
    const resGuardianNotFound = await post(
      "/v1/households/members/add-minor",
      {
        communitySlug: slugA1,
        householdId: householdA1Id,
        givenName: "GhostMinor",
        familyName: "Smith",
        dateOfBirth: "2020-01-01",
        guardianId: newId(),
      },
      ownerA1Token,
    );
    expect(resGuardianNotFound.status).toBe(404);
    expect(await resGuardianNotFound.text()).toBe("");

    const afterGuardianNotFound = await getCounts();
    expect(afterGuardianNotFound.persons).toBe(initial.persons);
    expect(afterGuardianNotFound.links).toBe(initial.links);
    expect(afterGuardianNotFound.audit).toBe(initial.audit);

    // 3. add-minor: rights all false -> 400, no rows written
    const resNoRights = await post(
      "/v1/households/members/add-minor",
      {
        communitySlug: slugA1,
        householdId: householdA1Id,
        givenName: "NoRightMinor",
        familyName: "Smith",
        dateOfBirth: "2020-01-01",
        guardianId: adultAliceId,
        rights: { consent: false, pickup: false, view: false, manage: false },
      },
      ownerA1Token,
    );
    expect(resNoRights.status).toBe(400);
    expect(await resNoRights.text()).toBe("");

    const afterNoRights = await getCounts();
    expect(afterNoRights.persons).toBe(initial.persons);
    expect(afterNoRights.links).toBe(initial.links);
    expect(afterNoRights.audit).toBe(initial.audit);

    // 4. link-guardian: duplicate link -> 409, no second link or extra audit
    const resDupLink = await post(
      "/v1/households/guardians/link",
      {
        communitySlug: slugA1,
        householdId: householdA1Id,
        guardianId: adultBobId,
        childId: minorCharlieId,
      },
      ownerA1Token,
    );
    expect(resDupLink.status).toBe(409);
    expect(await resDupLink.text()).toBe("");

    const afterDupLink = await getCounts();
    expect(afterDupLink.links).toBe(initial.links);
    expect(afterDupLink.activity).toBe(initial.activity);
    expect(afterDupLink.audit).toBe(initial.audit);

    // 5. unlink-guardian: last guardian -> 409, no delete or audit
    // Find Daisy's only guardian link
    const daisyLink = await withAppTransaction(secondApp, scopeA1, async (tx) => {
      const rows = await tx<{ id: string }[]>`
        select id::text as id from app.guardian_links where child_person_id = ${minorDaisyId}::uuid
      `;
      return rows[0]!.id;
    });

    const resLastGuardian = await post(
      "/v1/households/guardians/unlink",
      {
        communitySlug: slugA1,
        householdId: householdA1Id,
        linkId: daisyLink,
      },
      ownerA1Token,
    );
    expect(resLastGuardian.status).toBe(409);
    expect(await resLastGuardian.text()).toBe("");

    const afterLastGuardian = await getCounts();
    expect(afterLastGuardian.links).toBe(initial.links);
    expect(afterLastGuardian.activity).toBe(initial.activity);
    expect(afterLastGuardian.audit).toBe(initial.audit);

    // 6. rename: stale version -> 409, version unchanged, no audit
    const resStaleRename = await post(
      "/v1/households/rename",
      {
        communitySlug: slugA1,
        householdId: householdA1Id,
        version: 999,
        label: "Should Not Apply",
      },
      ownerA1Token,
    );
    expect(resStaleRename.status).toBe(409);
    expect(await resStaleRename.text()).toBe("");

    const afterStaleRename = await getCounts();
    expect(afterStaleRename.hhVersion).toBe(initial.hhVersion);
    expect(afterStaleRename.audit).toBe(initial.audit);

    // 7. move-adult: adult holding guardian links -> 409, version unchanged, no audit
    const resMoveWithLinks = await post(
      "/v1/households/members/move-adult",
      {
        communitySlug: slugA1,
        householdId: null,
        personId: adultAliceId,
        version: 2,
      },
      ownerA1Token,
    );
    expect(resMoveWithLinks.status).toBe(409);
    expect(await resMoveWithLinks.text()).toBe("");

    const afterMoveWithLinks = await getCounts();
    expect(afterMoveWithLinks.audit).toBe(initial.audit);

    // 8. permission denial: denied caller writes and commits the denial audit row
    const resDenied = await post(
      "/v1/households/members/add-minor",
      {
        communitySlug: slugA1,
        householdId: householdA1Id,
        givenName: "DeniedMinor",
        familyName: "Smith",
        dateOfBirth: "2020-01-01",
        guardianId: adultAliceId,
      },
      manageOnlyToken,
    );
    expect(resDenied.status).toBe(403);
    expect(await resDenied.text()).toBe("");

    const afterDenied = await getCounts();
    expect(afterDenied.persons).toBe(initial.persons);
    // Audit row count increased by 1 for the denial audit event
    expect(afterDenied.audit).toBe(initial.audit + 1);

    const denialEvent = await withAppTransaction(secondApp, scopeA1, async (tx) => {
      const rows = await tx<{ action: string; purpose: string }[]>`
        select action, purpose from app.audit_events
        order by occurred_at desc limit 1
      `;
      return rows[0]!;
    });
    expect(denialEvent.action).toBe("people.permission.denied");
    expect(denialEvent.purpose).toBe("people.restricted.read");

    // 9. rename also needs people.restricted.read: manage-only is 403
    const beforeRenameDenied = await getCounts();
    const resRenameDenied = await post(
      "/v1/households/rename",
      {
        communitySlug: slugA1,
        householdId: householdA1Id,
        version: 1,
        label: "Denied Rename",
      },
      manageOnlyToken,
    );
    expect(resRenameDenied.status).toBe(403);
    expect(await resRenameDenied.text()).toBe("");
    const afterRenameDenied = await getCounts();
    expect(afterRenameDenied.audit).toBe(beforeRenameDenied.audit + 1);
    const renameDenial = await withAppTransaction(secondApp, scopeA1, async (tx) => {
      const rows = await tx<{ action: string; purpose: string }[]>`
        select action, purpose from app.audit_events
        order by occurred_at desc limit 1
      `;
      return rows[0]!;
    });
    expect(renameDenial.action).toBe("people.permission.denied");
    expect(renameDenial.purpose).toBe("people.restricted.read");
  });

  it("pins the household predicate in readHouseholdDetail across co-located households (finding H2)", async () => {
    type Detail = {
      householdId: string;
      label: string | null;
      adults: Array<{ personId: string; givenName: string; familyName: string }>;
      minors: { childCount: number; children?: Array<{ personId: string; label: string }> };
      guardians: Array<{
        linkId: string;
        guardianId: string;
        childId: string;
        child?: { personId: string; label: string };
      }>;
    };
    const read = async (token: string, householdId: string): Promise<Detail> => {
      const res = await post("/v1/households/read", { communitySlug: slugA1, householdId }, token);
      expect(res.status).toBe(200);
      return (await res.json()) as Detail;
    };

    // 1. A caller holding people.restricted.read reads Household A1 ("The Smiths"): the label,
    //    the adults, and the number of children of this household only.
    const bodyA1Restricted = await read(restrictedOnlyToken, householdA1Id);
    expect(bodyA1Restricted.householdId).toBe(householdA1Id);
    expect(bodyA1Restricted.label).toBe("The Smiths");

    // Adults: only Alice and Bob; Evan and Fiona from Household 2 must NOT appear
    const adultIdsA1 = bodyA1Restricted.adults.map((a) => a.personId);
    expect(adultIdsA1).toContain(adultAliceId);
    expect(adultIdsA1).toContain(adultBobId);
    expect(adultIdsA1).not.toContain(adultEvanId);
    expect(adultIdsA1).not.toContain(adultFionaId);
    expect(bodyA1Restricted.adults).toHaveLength(2);

    // Children: Charlie and Daisy count, George (Household 2) does not
    expect(bodyA1Restricted.minors).toEqual({ childCount: 2 });
    expect(bodyA1Restricted.guardians).toEqual([]);

    // 1b. A Community Admin reads Household A1: the same predicate holds for ids and links.
    const adminA1 = await read(ownerA1Token, householdA1Id);
    const minorIdsA1 = (adminA1.minors.children ?? []).map((m) => m.personId);
    expect(minorIdsA1).toContain(minorCharlieId);
    expect(minorIdsA1).toContain(minorDaisyId);
    expect(minorIdsA1).not.toContain(minorGeorgeId);
    expect(adminA1.minors.childCount).toBe(2);
    expect(minorIdsA1).toHaveLength(2);

    // Guardian links: only links for Charlie and Daisy; links involving George or Evan/Fiona must NOT appear
    const linkIdsA1 = adminA1.guardians.map((g) => g.linkId);
    const linkChildIdsA1 = adminA1.guardians.map((g) => g.childId);
    const linkGuardianIdsA1 = adminA1.guardians.map((g) => g.guardianId);
    expect(linkIdsA1).toContain(guardianLinkId);
    expect(linkIdsA1).not.toContain(guardianLinkGeorgeId);
    expect(linkChildIdsA1).toContain(minorCharlieId);
    expect(linkChildIdsA1).toContain(minorDaisyId);
    expect(linkChildIdsA1).not.toContain(minorGeorgeId);
    expect(linkGuardianIdsA1).not.toContain(adultEvanId);
    expect(linkGuardianIdsA1).not.toContain(adultFionaId);
    expect(adminA1.guardians).toHaveLength(3);

    // 2. View-only caller reads Household A1
    const bodyA1View = await read(viewOnlyToken, householdA1Id);
    const adultIdsA1View = bodyA1View.adults.map((a) => a.personId);
    expect(adultIdsA1View).toContain(adultAliceId);
    expect(adultIdsA1View).toContain(adultBobId);
    expect(adultIdsA1View).not.toContain(adultEvanId);
    expect(adultIdsA1View).not.toContain(adultFionaId);
    expect(bodyA1View.adults).toHaveLength(2);
    expect(bodyA1View.minors).toEqual({ childCount: 2 });
    expect(bodyA1View.guardians).toEqual([]);

    // 3. A caller holding people.restricted.read reads Household A2 ("The Johnsons")
    const bodyA2Restricted = await read(restrictedOnlyToken, householdA1SecondId);
    expect(bodyA2Restricted.householdId).toBe(householdA1SecondId);
    expect(bodyA2Restricted.label).toBe("The Johnsons");

    // Adults: only Evan and Fiona; Alice and Bob must NOT appear
    const adultIdsA2 = bodyA2Restricted.adults.map((a) => a.personId);
    expect(adultIdsA2).toContain(adultEvanId);
    expect(adultIdsA2).toContain(adultFionaId);
    expect(adultIdsA2).not.toContain(adultAliceId);
    expect(adultIdsA2).not.toContain(adultBobId);
    expect(bodyA2Restricted.adults).toHaveLength(2);

    // Children: only George counts
    expect(bodyA2Restricted.minors).toEqual({ childCount: 1 });
    expect(bodyA2Restricted.guardians).toEqual([]);

    // 3b. A Community Admin reads Household A2
    const adminA2 = await read(ownerA1Token, householdA1SecondId);
    const minorIdsA2 = (adminA2.minors.children ?? []).map((m) => m.personId);
    expect(minorIdsA2).toContain(minorGeorgeId);
    expect(minorIdsA2).not.toContain(minorCharlieId);
    expect(minorIdsA2).not.toContain(minorDaisyId);
    expect(minorIdsA2).toHaveLength(1);
    // The numbering restarts in each household: George is Child 1 of his own.
    expect(adminA2.minors.children).toEqual([
      { personId: minorGeorgeId, label: "Child 1", version: 1 },
    ]);

    // Guardian links: only George's links; Charlie and Daisy's links must NOT appear
    const linkIdsA2 = adminA2.guardians.map((g) => g.linkId);
    const linkChildIdsA2 = adminA2.guardians.map((g) => g.childId);
    expect(linkIdsA2).toContain(guardianLinkGeorgeId);
    expect(linkIdsA2).not.toContain(guardianLinkId);
    expect(linkChildIdsA2).toContain(minorGeorgeId);
    expect(linkChildIdsA2).not.toContain(minorCharlieId);
    expect(linkChildIdsA2).not.toContain(minorDaisyId);
    expect(adminA2.guardians).toHaveLength(2);
    for (const link of adminA2.guardians) {
      expect(link.child).toEqual({ personId: minorGeorgeId, label: "Child 1" });
    }

    // 4. View-only caller reads Household A2
    const bodyA2View = await read(viewOnlyToken, householdA1SecondId);
    const adultIdsA2View = bodyA2View.adults.map((a) => a.personId);
    expect(adultIdsA2View).toContain(adultEvanId);
    expect(adultIdsA2View).toContain(adultFionaId);
    expect(adultIdsA2View).not.toContain(adultAliceId);
    expect(adultIdsA2View).not.toContain(adultBobId);
    expect(bodyA2View.adults).toHaveLength(2);
    expect(bodyA2View.minors).toEqual({ childCount: 1 });
    expect(bodyA2View.guardians).toEqual([]);
  });

  it("rejects a partial rights object on add-minor and link; omitted rights default to view and consent", async () => {
    const scopeA1 = { orgId: orgIdA, communityId: communityIdA1 };
    const rightsOf = async (childId: string, guardianId: string) =>
      withAppTransaction(secondApp, scopeA1, async (tx) => {
        const rows = await tx<
          { consent: boolean; pickup: boolean; view: boolean; manage: boolean }[]
        >`
          select consent, pickup, view, manage from app.guardian_links
          where child_person_id = ${childId}::uuid and guardian_person_id = ${guardianId}::uuid
        `;
        expect(rows).toHaveLength(1);
        return rows[0]!;
      });
    const countPersonsAndLinks = async () =>
      withAppTransaction(secondApp, scopeA1, async (tx) => {
        const persons = await tx<{ n: string }[]>`select count(*)::text as n from app.persons`;
        const links = await tx<{ n: string }[]>`select count(*)::text as n from app.guardian_links`;
        return { persons: Number(persons[0]!.n), links: Number(links[0]!.n) };
      });

    const beforePartialAdd = await countPersonsAndLinks();
    const resPartialAdd = await post(
      "/v1/households/members/add-minor",
      {
        communitySlug: slugA1,
        householdId: householdA1Id,
        givenName: "RightsPartial",
        familyName: "Smith",
        dateOfBirth: "2019-05-05",
        guardianId: adultAliceId,
        rights: { pickup: true },
      },
      ownerA1Token,
    );
    expect(resPartialAdd.status).toBe(400);
    expect(await countPersonsAndLinks()).toEqual(beforePartialAdd);

    const resAddNone = await post(
      "/v1/households/members/add-minor",
      {
        communitySlug: slugA1,
        householdId: householdA1Id,
        givenName: "RightsNone",
        familyName: "Smith",
        dateOfBirth: "2019-05-05",
        guardianId: adultAliceId,
      },
      ownerA1Token,
    );
    expect(resAddNone.status).toBe(201);
    const childNone = ((await resAddNone.json()) as { personId: string }).personId;
    expect(await rightsOf(childNone, adultAliceId)).toEqual({
      consent: true,
      pickup: false,
      view: true,
      manage: false,
    });

    const beforePartialLink = await countPersonsAndLinks();
    const resLinkPartial = await post(
      "/v1/households/guardians/link",
      {
        communitySlug: slugA1,
        householdId: householdA1Id,
        guardianId: adultBobId,
        childId: childNone,
        rights: { pickup: true },
      },
      ownerA1Token,
    );
    expect(resLinkPartial.status).toBe(400);
    expect(await countPersonsAndLinks()).toEqual(beforePartialLink);

    const resLinkNone = await post(
      "/v1/households/guardians/link",
      {
        communitySlug: slugA1,
        householdId: householdA1Id,
        guardianId: adultBobId,
        childId: childNone,
      },
      ownerA1Token,
    );
    expect(resLinkNone.status).toBe(201);
    expect(await rightsOf(childNone, adultBobId)).toEqual({
      consent: true,
      pickup: false,
      view: true,
      manage: false,
    });
  });

  it("add-adult: a household in another organisation or community answers 404 and writes no person", async () => {
    const scopeA2 = { orgId: orgIdA, communityId: communityIdA2 };
    const countPersonsA2 = async () =>
      withAppTransaction(secondApp, scopeA2, async (tx) => {
        const [row] = await tx<{ count: number }[]>`select count(*)::int as count from app.persons`;
        return row!.count;
      });
    const beforeA2 = await countPersonsA2();

    // Cross-community: Community A2 owner tries to add an adult to householdA1Id (which is in Community A1)
    const resCrossComm = await post(
      "/v1/households/members/add-adult",
      {
        communitySlug: slugA2,
        householdId: householdA1Id,
        givenName: "CrossComm",
        familyName: "Person",
      },
      ownerA2Token,
    );
    expect(resCrossComm.status).toBe(404);
    expect(await resCrossComm.text()).toBe("");

    // Cross-organisation: Org B owner tries to add an adult to householdA1Id (which is in Org A)
    const scopeB1 = { orgId: orgIdB, communityId: communityIdB1 };
    const countPersonsB1 = async () =>
      withAppTransaction(secondApp, scopeB1, async (tx) => {
        const [row] = await tx<{ count: number }[]>`select count(*)::int as count from app.persons`;
        return row!.count;
      });
    const beforeB1 = await countPersonsB1();

    const resCrossOrg = await post(
      "/v1/households/members/add-adult",
      {
        communitySlug: slugB1,
        householdId: householdA1Id,
        givenName: "CrossOrg",
        familyName: "Person",
      },
      ownerB1Token,
    );
    expect(resCrossOrg.status).toBe(404);
    expect(await resCrossOrg.text()).toBe("");

    expect(await countPersonsA2()).toBe(beforeA2);
    expect(await countPersonsB1()).toBe(beforeB1);
  });

  it("add-adult: creates an adult in the household with clear names, version 1 and two audit rows", async () => {
    const scopeA1 = { orgId: orgIdA, communityId: communityIdA1 };
    const res = await post(
      "/v1/households/members/add-adult",
      {
        communitySlug: slugA1,
        householdId: householdA1Id,
        givenName: "Diana",
        familyName: "Prince",
        email: "diana.prince@example.test",
        phone: "+61412555123",
        dateOfBirth: "1990-05-15",
      },
      ownerA1Token,
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { personId: string };
    expect(typeof body.personId).toBe("string");

    await withAppTransaction(secondApp, scopeA1, async (tx) => {
      const [person] = await tx<
        {
          given_name: string;
          family_name: string;
          age_basis: string;
          is_minor: boolean;
          household_id: string;
          version: number;
        }[]
      >`
        select given_name, family_name, age_basis, is_minor, household_id::text, version
        from app.persons
        where id = ${body.personId}::uuid
      `;
      expect(person).toBeDefined();
      expect(person!.given_name).toBe("Diana");
      expect(person!.family_name).toBe("Prince");
      expect(person!.age_basis).toBe("date_of_birth");
      expect(person!.is_minor).toBe(false);
      expect(person!.household_id).toBe(householdA1Id);
      expect(person!.version).toBe(1);

      const audits = await tx<{ action: string; target_ids: string[] }[]>`
        select action, target_ids::text[] as target_ids
        from app.audit_events
        where ${body.personId}::uuid = any(target_ids)
        order by seq asc
      `;
      expect(audits.map((a) => a.action)).toEqual([
        "people.person.created",
        "people.person.household_moved",
      ]);
      expect(audits[0]!.target_ids).toEqual([body.personId]);
      expect(audits[1]!.target_ids).toEqual([body.personId, householdA1Id]);
    });
  });

  it("add-adult: an under-18 date of birth answers 400 and writes no person", async () => {
    const scopeA1 = { orgId: orgIdA, communityId: communityIdA1 };
    const countPersonsA1 = async () =>
      withAppTransaction(secondApp, scopeA1, async (tx) => {
        const [row] = await tx<{ count: number }[]>`select count(*)::int as count from app.persons`;
        return row!.count;
      });
    const beforeA1 = await countPersonsA1();

    const res = await post(
      "/v1/households/members/add-adult",
      {
        communitySlug: slugA1,
        householdId: householdA1Id,
        givenName: "Young",
        familyName: "Person",
        dateOfBirth: "2015-06-01",
      },
      ownerA1Token,
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toBe("");
    expect(await countPersonsA1()).toBe(beforeA1);
  });

  it("add-adult: an 81-character name answers 400", async () => {
    const res = await post(
      "/v1/households/members/add-adult",
      {
        communitySlug: slugA1,
        householdId: householdA1Id,
        givenName: "A".repeat(81),
        familyName: "Person",
      },
      ownerA1Token,
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toBe("");
  });

  it("add-adult: a caller without people.restricted.read answers 403 and the denial is audited in the database", async () => {
    const scopeA1 = { orgId: orgIdA, communityId: communityIdA1 };
    const beforeDenied = await withAppTransaction(secondApp, scopeA1, async (tx) => {
      const [persons] = await tx<
        { count: number }[]
      >`select count(*)::int as count from app.persons`;
      const [audit] = await tx<
        { count: number }[]
      >`select count(*)::int as count from app.audit_events`;
      return { persons: persons!.count, audit: audit!.count };
    });

    const res = await post(
      "/v1/households/members/add-adult",
      {
        communitySlug: slugA1,
        householdId: householdA1Id,
        givenName: "Denied",
        familyName: "Caller",
      },
      manageOnlyToken,
    );
    expect(res.status).toBe(403);
    expect(await res.text()).toBe("");

    const afterDenied = await withAppTransaction(secondApp, scopeA1, async (tx) => {
      const [persons] = await tx<
        { count: number }[]
      >`select count(*)::int as count from app.persons`;
      const [audit] = await tx<
        { count: number }[]
      >`select count(*)::int as count from app.audit_events`;
      const [latest] = await tx<{ action: string; purpose: string }[]>`
        select action, purpose from app.audit_events
        order by occurred_at desc limit 1
      `;
      return { persons: persons!.count, audit: audit!.count, latest: latest! };
    });

    expect(afterDenied.persons).toBe(beforeDenied.persons);
    expect(afterDenied.audit).toBe(beforeDenied.audit + 1);
    expect(afterDenied.latest.action).toBe("people.permission.denied");
    expect(afterDenied.latest.purpose).toBe("people.restricted.read");
  });

  it("add-adult: a duplicate email answers 409 with an empty body and writes no second person", async () => {
    const scopeA1 = { orgId: orgIdA, communityId: communityIdA1 };
    const countPersonsA1 = async () =>
      withAppTransaction(secondApp, scopeA1, async (tx) => {
        const [row] = await tx<{ count: number }[]>`select count(*)::int as count from app.persons`;
        return row!.count;
      });

    const email = "duplicate.adult@example.test";
    const res1 = await post(
      "/v1/households/members/add-adult",
      {
        communitySlug: slugA1,
        householdId: householdA1Id,
        givenName: "First",
        familyName: "Person",
        email,
      },
      ownerA1Token,
    );
    expect(res1.status).toBe(201);
    const countAfterFirst = await countPersonsA1();

    const res2 = await post(
      "/v1/households/members/add-adult",
      {
        communitySlug: slugA1,
        householdId: householdA1Id,
        givenName: "Second",
        familyName: "Different",
        email,
      },
      ownerA1Token,
    );
    expect(res2.status).toBe(409);
    expect(await res2.text()).toBe("");

    const countAfterSecond = await countPersonsA1();
    expect(countAfterSecond).toBe(countAfterFirst);
  });

  it("household write routes: a caller without people.manage answers 403 and the denial is audited as people.person.manage", async () => {
    const scopeA1 = { orgId: orgIdA, communityId: communityIdA1 };
    const snapshot = async () =>
      withAppTransaction(secondApp, scopeA1, async (tx) => {
        const [persons] = await tx<
          { count: number }[]
        >`select count(*)::int as count from app.persons`;
        const [households] = await tx<
          { count: number }[]
        >`select count(*)::int as count from app.households`;
        const [links] = await tx<
          { count: number }[]
        >`select count(*)::int as count from app.guardian_links`;
        const [activity] = await tx<
          { count: number }[]
        >`select count(*)::int as count from app.person_activity`;
        const [household] = await tx<{ label: Uint8Array | null; version: number }[]>`
          select label, version from app.households where id = ${householdA1Id}::uuid
        `;
        const [alice] = await tx<{ household_id: string | null; version: number }[]>`
          select household_id, version from app.persons where id = ${adultAliceId}::uuid
        `;
        const [audit] = await tx<
          { count: number }[]
        >`select count(*)::int as count from app.audit_events`;
        return {
          rows: {
            persons: persons!.count,
            households: households!.count,
            links: links!.count,
            activity: activity!.count,
            household: household!,
            alice: alice!,
          },
          audit: audit!.count,
        };
      });
    const latestAudit = async () =>
      withAppTransaction(secondApp, scopeA1, async (tx) => {
        const [row] = await tx<{ action: string; purpose: string }[]>`
          select action, purpose from app.audit_events order by seq desc limit 1
        `;
        return row!;
      });

    const requests: { path: string; body: Record<string, unknown> }[] = [
      { path: "/v1/households/create", body: { communitySlug: slugA1, label: "Denied" } },
      {
        path: "/v1/households/rename",
        body: { communitySlug: slugA1, householdId: householdA1Id, version: 1, label: "Denied" },
      },
      {
        path: "/v1/households/members/move-adult",
        body: { communitySlug: slugA1, householdId: null, personId: adultAliceId, version: 1 },
      },
      {
        path: "/v1/households/members/add-minor",
        body: {
          communitySlug: slugA1,
          householdId: householdA1Id,
          givenName: "DeniedMinor",
          familyName: "Smith",
          dateOfBirth: "2020-01-01",
          guardianId: adultAliceId,
        },
      },
      {
        path: "/v1/households/members/add-adult",
        body: {
          communitySlug: slugA1,
          householdId: householdA1Id,
          givenName: "DeniedAdult",
          familyName: "Caller",
        },
      },
      {
        path: "/v1/households/guardians/link",
        body: {
          communitySlug: slugA1,
          householdId: householdA1Id,
          guardianId: adultAliceId,
          childId: minorDaisyId,
        },
      },
      {
        path: "/v1/households/guardians/unlink",
        body: { communitySlug: slugA1, householdId: householdA1Id, linkId: guardianLinkId },
      },
    ];

    for (const { path, body } of requests) {
      const before = await snapshot();
      const res = await post(path, body, restrictedOnlyToken);
      expect(res.status, path).toBe(403);
      expect(await res.text(), path).toBe("");
      const after = await snapshot();
      expect(after.rows, path).toEqual(before.rows);
      expect(after.audit, path).toBe(before.audit + 1);
      expect(await latestAudit(), path).toEqual({
        action: "people.permission.denied",
        purpose: "people.person.manage",
      });
    }
  });

  it("rename answers 422 label_contains_child_name and nothing else, and changes nothing", async () => {
    const scopeA1 = { orgId: orgIdA, communityId: communityIdA1 };
    const householdId = await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(secondApp, scopeA1, async (tx) => {
        const household = await createHousehold(tx, kms, KEY_ARN, {
          now,
          label: "Quillonwick",
          actorUserId: null,
        });
        await createPerson(tx, kms, KEY_ARN, {
          now,
          declaredAdult: false,
          householdId: household.householdId,
          dateOfBirth: "2018-05-05",
          givenName: "Zephyrine",
          familyName: "Quillonwick",
          email: null,
          phone: null,
          actorUserId: null,
        });
        return household.householdId;
      }),
    );
    const state = () =>
      withAppTransaction(secondApp, scopeA1, async (tx) => {
        const [household] = await tx<{ version: number }[]>`
          select version from app.households where id = ${householdId}::uuid
        `;
        const [audit] = await tx<{ count: number }[]>`
          select count(*)::int as count from app.audit_events
        `;
        return { version: household!.version, audit: audit!.count };
      });
    const before = await state();

    // ownerA1 is the Community Admin of this community.
    const res = await post(
      "/v1/households/rename",
      { communitySlug: slugA1, householdId, version: 1, label: "Zephyrine's family" },
      ownerA1Token,
    );

    expect(res.status).toBe(422);
    expect(await res.text()).toBe('{"code":"label_contains_child_name"}');
    expect(await state()).toEqual(before);
  });

  it("add-minor answers 422 label_contains_child_name and nothing else onto a label naming the child", async () => {
    const scopeA1 = { orgId: orgIdA, communityId: communityIdA1 };
    const family = await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(secondApp, scopeA1, async (tx) => {
        // A new family has no children, so its label is not checked when it is created.
        const household = await createHousehold(tx, kms, KEY_ARN, {
          now,
          label: "Quillonwick (Zephyrine)",
          actorUserId: null,
        });
        const adult = await createPerson(tx, kms, KEY_ARN, {
          now,
          declaredAdult: true,
          householdId: household.householdId,
          dateOfBirth: null,
          givenName: "Aurelia",
          familyName: "Quillonwick",
          email: null,
          phone: null,
          actorUserId: null,
        });
        return { householdId: household.householdId, adultId: adult.personId };
      }),
    );
    const state = () =>
      withAppTransaction(secondApp, scopeA1, async (tx) => {
        const [persons] = await tx<{ count: number }[]>`
          select count(*)::int as count from app.persons
        `;
        const [links] = await tx<{ count: number }[]>`
          select count(*)::int as count from app.guardian_links
        `;
        const [audit] = await tx<{ count: number }[]>`
          select count(*)::int as count from app.audit_events
        `;
        return { persons: persons!.count, links: links!.count, audit: audit!.count };
      });
    const before = await state();

    const res = await post(
      "/v1/households/members/add-minor",
      {
        communitySlug: slugA1,
        householdId: family.householdId,
        givenName: "Zephyrine",
        familyName: "Quillonwick",
        dateOfBirth: "2018-05-05",
        guardianId: family.adultId,
      },
      ownerA1Token,
    );

    expect(res.status).toBe(422);
    expect(await res.text()).toBe('{"code":"label_contains_child_name"}');
    expect(await state()).toEqual(before);
  });

  type Family = {
    householdId: string;
    firstAdultId: string;
    secondAdultId: string;
    childId: string | null;
    // The child's links to the first and the second adult.
    linkIds: string[];
  };

  // A family of two adults, with a child linked to the first (and to both when asked).
  async function seedFamily(
    scope: { orgId: string; communityId: string },
    options: { child: boolean; bothLinked?: boolean },
  ): Promise<Family> {
    return withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(secondApp, scope, async (tx) => {
        const household = await createHousehold(tx, kms, KEY_ARN, {
          now,
          label: "Wexcombe",
          actorUserId: null,
        });
        const adult = (givenName: string) =>
          createPerson(tx, kms, KEY_ARN, {
            now,
            declaredAdult: true,
            householdId: household.householdId,
            dateOfBirth: null,
            givenName,
            familyName: "Wexcombe",
            email: null,
            phone: null,
            actorUserId: null,
          });
        const first = await adult("Aurelia");
        const second = await adult("Benedict");
        const family: Family = {
          householdId: household.householdId,
          firstAdultId: first.personId,
          secondAdultId: second.personId,
          childId: null,
          linkIds: [],
        };
        if (!options.child) {
          return family;
        }
        const child = await addMinor(tx, kms, KEY_ARN, {
          now,
          householdId: household.householdId,
          givenName: "Zephyrine",
          familyName: "Wexcombe",
          dateOfBirth: "2018-05-05",
          guardianId: first.personId,
          actorUserId: null,
        });
        family.childId = child.personId;
        family.linkIds.push(child.linkId);
        if (options.bothLinked === true) {
          const link = await linkGuardian(tx, {
            now,
            householdId: household.householdId,
            guardianPersonId: second.personId,
            childPersonId: child.personId,
            consent: true,
            pickup: false,
            view: true,
            manage: false,
            actorUserId: null,
          });
          family.linkIds.push(link.linkId);
        }
        return family;
      }),
    );
  }

  // What a write about one family could change, and the number of audit rows of the community.
  async function familyState(scope: { orgId: string; communityId: string }, householdId: string) {
    return withAppTransaction(secondApp, scope, async (tx) => {
      const [household] = await tx<{ version: number; label: Uint8Array | null }[]>`
        select version, label from app.households where id = ${householdId}::uuid
      `;
      const [persons] = await tx<{ count: number }[]>`
        select count(*)::int as count from app.persons
      `;
      const [links] = await tx<{ count: number }[]>`
        select count(*)::int as count from app.guardian_links
      `;
      const [activity] = await tx<{ count: number }[]>`
        select count(*)::int as count from app.person_activity
      `;
      const [audit] = await tx<{ count: number }[]>`
        select count(*)::int as count from app.audit_events
      `;
      return {
        rows: {
          household: household!,
          persons: persons!.count,
          links: links!.count,
          activity: activity!.count,
        },
        audit: audit!.count,
      };
    });
  }

  async function lastAudit(scope: { orgId: string; communityId: string }) {
    return withAppTransaction(secondApp, scope, async (tx) => {
      const [row] = await tx<{ action: string; purpose: string; target_ids: string[] }[]>`
        select action, purpose, target_ids from app.audit_events order by seq desc limit 1
      `;
      return row!;
    });
  }

  // Everything a caller can tell two answers apart by, the date aside.
  async function answer(res: Response) {
    const headers = [...res.headers.entries()].filter(([name]) => name !== "date");
    return { status: res.status, body: await res.text(), headers };
  }

  // Hides or shows a child the way a later chunk will. The user triggers refuse that today, so it
  // is done as the migrator with them off (see the other hidden-row tests).
  async function setChildHidden(
    scope: { orgId: string; communityId: string },
    childId: string,
    hidden: boolean,
  ): Promise<void> {
    const direct = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    try {
      await withAppTransaction(direct, scope, async (tx) => {
        await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
        await tx`
          update app.persons
          set deleted_at = case when ${hidden} then now() - interval '1 hour' end,
              deleted_by = case when ${hidden} then ${newId()}::uuid end
          where id = ${childId}::uuid
        `;
        await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
      });
    } finally {
      await direct.end({ timeout: 1 });
    }
  }

  const addChildBody = (family: Family) => ({
    communitySlug: slugA1,
    householdId: family.householdId,
    givenName: "Quillon",
    familyName: "Wexcombe",
    dateOfBirth: "2019-05-05",
    guardianId: family.firstAdultId,
  });

  it("pin 74: an org_admin without community_admin gets 403 from add-minor, and no child is written", async () => {
    const scope = { orgId: orgIdA, communityId: communityIdA1 };
    const family = await seedFamily(scope, { child: false });
    // org_admin holds people.manage and people.restricted.read. The Community Admin of another
    // community of the organisation is not one here.
    for (const token of [orgAdminToken, ownerA2Token]) {
      const before = await familyState(scope, family.householdId);
      const res = await post("/v1/households/members/add-minor", addChildBody(family), token);
      expect(res.status).toBe(403);
      expect(await res.text()).toBe("");
      const after = await familyState(scope, family.householdId);
      expect(after.rows).toEqual(before.rows);
      expect(after.audit).toBe(before.audit + 1);
      const denial = await lastAudit(scope);
      expect(denial.action).toBe("people.permission.denied");
      expect(denial.target_ids).toEqual([orgIdA, communityIdA1]);
    }

    const added = await post(
      "/v1/households/members/add-minor",
      addChildBody(family),
      ownerA1Token,
    );
    expect(added.status).toBe(201);
    expect(Object.keys((await added.json()) as object).sort()).toEqual(["linkId", "personId"]);
  });

  it("a holder of community_admin alone adds a child, links and unlinks a guardian, and gets ids only", async () => {
    // ownerA2 holds community_admin in community A2 and no organisation role.
    const scope = { orgId: orgIdA, communityId: communityIdA2 };
    const family = await seedFamily(scope, { child: false });

    const added = await post(
      "/v1/households/members/add-minor",
      { ...addChildBody(family), communitySlug: slugA2 },
      ownerA2Token,
    );
    expect(added.status).toBe(201);
    const child = (await added.json()) as { personId: string; linkId: string };
    expect(Object.keys(child).sort()).toEqual(["linkId", "personId"]);

    const linked = await post(
      "/v1/households/guardians/link",
      {
        communitySlug: slugA2,
        householdId: family.householdId,
        guardianId: family.secondAdultId,
        childId: child.personId,
      },
      ownerA2Token,
    );
    expect(linked.status).toBe(201);
    const link = (await linked.json()) as { linkId: string };
    expect(Object.keys(link)).toEqual(["linkId"]);

    const unlinked = await post(
      "/v1/households/guardians/unlink",
      { communitySlug: slugA2, householdId: family.householdId, linkId: link.linkId },
      ownerA2Token,
    );
    expect(unlinked.status).toBe(200);
    expect(await unlinked.json()).toEqual({});
  });

  it("pin 75: a non-admin linking a minor gets the same 404 as for a missing person", async () => {
    const scope = { orgId: orgIdA, communityId: communityIdA1 };
    const family = await seedFamily(scope, { child: true });
    const body = (childId: string) => ({
      communitySlug: slugA1,
      householdId: family.householdId,
      guardianId: family.secondAdultId,
      childId,
    });
    const before = await familyState(scope, family.householdId);

    const child = await answer(
      await post("/v1/households/guardians/link", body(family.childId!), orgAdminToken),
    );
    const missing = await answer(
      await post("/v1/households/guardians/link", body(newId()), orgAdminToken),
    );
    expect(child.status).toBe(404);
    expect(child.body).toBe("");
    expect(child).toEqual(missing);
    expect(await familyState(scope, family.householdId)).toEqual(before);

    // A caller without the permissions gets one answer for a child and for nobody, too.
    for (const childId of [family.childId!, newId()]) {
      const res = await post("/v1/households/guardians/link", body(childId), viewOnlyToken);
      expect(res.status).toBe(403);
      expect(await res.text()).toBe("");
    }

    // An adult target keeps its answer.
    const adult = await post(
      "/v1/households/guardians/link",
      body(family.firstAdultId),
      orgAdminToken,
    );
    expect(adult.status).toBe(400);

    const linked = await post("/v1/households/guardians/link", body(family.childId!), ownerA1Token);
    expect(linked.status).toBe(201);
    expect(Object.keys((await linked.json()) as object)).toEqual(["linkId"]);
  });

  it("a non-admin unlinking a child's guardian gets the same 404 as for a missing link, for a hidden child too", async () => {
    const scope = { orgId: orgIdA, communityId: communityIdA1 };
    const family = await seedFamily(scope, { child: true, bothLinked: true });
    const body = (linkId: string) => ({
      communitySlug: slugA1,
      householdId: family.householdId,
      linkId,
    });
    const unlink = async (linkId: string, token: string) =>
      answer(await post("/v1/households/guardians/unlink", body(linkId), token));

    for (const hidden of [false, true]) {
      await setChildHidden(scope, family.childId!, hidden);
      const before = await familyState(scope, family.householdId);
      const childLink = await unlink(family.linkIds[1]!, orgAdminToken);
      const missing = await unlink(newId(), orgAdminToken);
      expect(childLink.status, `hidden ${hidden}`).toBe(404);
      expect(childLink.body).toBe("");
      expect(childLink).toEqual(missing);
      expect(await familyState(scope, family.householdId)).toEqual(before);
      for (const linkId of [family.linkIds[1]!, newId()]) {
        expect((await unlink(linkId, viewOnlyToken)).status).toBe(403);
      }
    }
    await setChildHidden(scope, family.childId!, false);

    const removed = await unlink(family.linkIds[1]!, ownerA1Token);
    expect(removed.status).toBe(200);
    expect(removed.body).toBe("{}");
  });

  it("pin 76: a non-admin rename of a family with a child answers 403 whatever the label", async () => {
    const scope = { orgId: orgIdA, communityId: communityIdA1 };
    const family = await seedFamily(scope, { child: true });
    const rename = (householdId: string, label: string | null, token: string, version = 1) =>
      post("/v1/households/rename", { communitySlug: slugA1, householdId, version, label }, token);

    // A hidden child still makes the family one with a child.
    for (const hidden of [false, true]) {
      await setChildHidden(scope, family.childId!, hidden);
      // A neutral label, the child's name, no label, and a stale version: one answer.
      const attempts: [string | null, number][] = [
        ["Marazion", 1],
        ["Zephyrine's family", 1],
        [null, 1],
        ["Marazion", 999],
      ];
      for (const [label, version] of attempts) {
        const before = await familyState(scope, family.householdId);
        const res = await rename(family.householdId, label, orgAdminToken, version);
        expect(res.status, `${String(label)} version ${version} hidden ${hidden}`).toBe(403);
        expect(await res.text()).toBe("");
        const after = await familyState(scope, family.householdId);
        expect(after.rows).toEqual(before.rows);
        expect(after.audit).toBe(before.audit + 1);
        expect(await lastAudit(scope)).toEqual({
          action: "people.permission.denied",
          purpose: "people.restricted.read",
          target_ids: [orgIdA, communityIdA1],
        });
      }
    }
    await setChildHidden(scope, family.childId!, false);

    // A family with no child keeps today's gate.
    const adultsOnly = await seedFamily(scope, { child: false });
    expect((await rename(adultsOnly.householdId, "Marazion", orgAdminToken)).status).toBe(200);
    // The Community Admin renames the family with a child.
    expect((await rename(family.householdId, "Marazion", ownerA1Token)).status).toBe(200);
  });

  // Second review of the pull request, "settings no test pins" 5. A hidden child is still the
  // family's child until they are purged, so a family whose only child is hidden is still a family
  // with a child: only a Community Admin renames it. The function-level answer was pinned already;
  // this pins it where a caller meets it.
  it("pin 142: a non-admin with people.manage and people.restricted.read renaming a family whose only child is hidden gets 403, and nothing changes", async () => {
    const scope = { orgId: orgIdA, communityId: communityIdA1 };
    const family = await seedFamily(scope, { child: true });
    await setChildHidden(scope, family.childId!, true);
    const rename = (householdId: string) =>
      post(
        "/v1/households/rename",
        { communitySlug: slugA1, householdId, version: 1, label: "Marazion" },
        orgAdminToken,
      );

    const before = await familyState(scope, family.householdId);
    const res = await rename(family.householdId);
    expect(res.status).toBe(403);
    expect(await res.text()).toBe("");
    const after = await familyState(scope, family.householdId);
    expect(after.rows).toEqual(before.rows);
    expect(after.audit).toBe(before.audit + 1);
    expect(await lastAudit(scope)).toEqual({
      action: "people.permission.denied",
      purpose: "people.restricted.read",
      target_ids: [orgIdA, communityIdA1],
    });

    // The same caller renames a family that has no child at all, so the refusal is the child's.
    const adultsOnly = await seedFamily(scope, { child: false });
    expect((await rename(adultsOnly.householdId)).status).toBe(200);
  });

  it("a non-admin rename waits for a child who is being added, and is then refused", async () => {
    const scope = { orgId: orgIdA, communityId: communityIdA1 };
    const family = await seedFamily(scope, { child: false });
    const direct = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    let inserted!: () => void;
    const childInserted = new Promise<void>((resolve) => {
      inserted = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const adding = withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(secondApp, scope, async (tx) => {
          await createPerson(tx, kms, KEY_ARN, {
            now,
            declaredAdult: false,
            householdId: family.householdId,
            dateOfBirth: "2019-05-05",
            givenName: "Quillon",
            familyName: "Wexcombe",
            email: null,
            phone: null,
            actorUserId: null,
          });
          inserted();
          await released;
        }),
      );
      await childInserted;

      let answered = false;
      const renaming = post(
        "/v1/households/rename",
        { communitySlug: slugA1, householdId: family.householdId, version: 1, label: "Marazion" },
        orgAdminToken,
      ).then((res) => {
        answered = true;
        return res;
      });
      // Go on when the rename is waiting for a lock (or has answered without waiting).
      for (let tries = 0; tries < 500 && !answered; tries += 1) {
        const [row] = await direct<{ waiting: number }[]>`
          select count(*)::int as waiting
          from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
        `;
        if ((row?.waiting ?? 0) > 0) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      release();
      await adding;

      const res = await renaming;
      expect(res.status).toBe(403);
      expect((await familyState(scope, family.householdId)).rows.household.version).toBe(1);
    } finally {
      release();
      await direct.end({ timeout: 1 });
    }
  });

  // Second review of the pull request, L3. A Community Admin's household read shows a guardian link to
  // a child who lives in another family with that family's label (spec Behaviour), on the link, and
  // the strict contract carries it. Everyone else gets no link to a child at all, and so no label.
  it("a Community Admin's household read carries the label of the family a guarded child lives in, and no one else's read carries the link", async () => {
    const scope = { orgId: orgIdA, communityId: communityIdA1 };
    const mine = await seedFamily(scope, { child: false });
    const theirs = await seedFamily(scope, { child: true });
    const crossLinkId = newId();
    const direct = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    try {
      // The product links a guardian to a child of the same family only, so a link across two
      // families (which older data can hold) is seeded in SQL as the migrator.
      await withAppTransaction(direct, scope, async (tx) => {
        await tx`
          insert into app.guardian_links (
            id, org_id, community_id, household_id, guardian_person_id, child_person_id,
            consent, pickup, view, manage
          ) values (
            ${crossLinkId}::uuid, ${scope.orgId}::uuid, ${scope.communityId}::uuid,
            ${mine.householdId}::uuid, ${mine.firstAdultId}::uuid, ${theirs.childId}::uuid,
            true, false, true, false
          )
        `;
      });
    } finally {
      await direct.end({ timeout: 1 });
    }
    const read = (token: string) =>
      post("/v1/households/read", { communitySlug: slugA1, householdId: mine.householdId }, token);

    const admin = await read(ownerA1Token);
    expect(admin.status).toBe(200);
    // Strict: the answer parses only if the contract names the field.
    const parsed = readHouseholdResponse.parse(await admin.json());
    const link = parsed.guardians.find((entry) => entry.linkId === crossLinkId);
    expect(link?.child).toEqual({ personId: theirs.childId, label: "Child 1" });
    expect(link?.childFamilyLabel).toBe("Wexcombe");

    for (const token of [orgAdminToken, restrictedOnlyToken, viewOnlyToken]) {
      const res = await read(token);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(readHouseholdResponse.parse(JSON.parse(text)).guardians).toEqual([]);
      expect(text).not.toContain(theirs.childId);
      expect(text).not.toContain("childFamilyLabel");
      expect(text).not.toContain("Child 1");
    }
  });

  it("a real household read answer parses with the contract, for a Community Admin and for everyone else", async () => {
    for (const token of [ownerA1Token, restrictedOnlyToken, viewOnlyToken]) {
      const res = await post(
        "/v1/households/read",
        { communitySlug: slugA1, householdId: householdA1Id },
        token,
      );
      expect(res.status).toBe(200);
      const parsed = readHouseholdResponse.safeParse(await res.json());
      expect(parsed.error?.issues ?? []).toEqual([]);
      expect(parsed.data?.adults.length).toBeGreaterThan(0);
      if (token === ownerA1Token) {
        expect(parsed.data?.guardians.length).toBeGreaterThan(0);
      }
    }
  });

  // ---- Edit, move, delete and restore a child (family records: children, Task 7) ----

  async function childVersion(scope: { orgId: string; communityId: string }, personId: string) {
    return withAppTransaction(secondApp, scope, async (tx) => {
      const [row] = await tx<{ version: number }[]>`
        select version from app.persons where id = ${personId}::uuid
      `;
      return row!.version;
    });
  }

  // The audit sequence number now, so the rows written by one call can be read after it.
  async function auditMark(scope: { orgId: string; communityId: string }): Promise<number> {
    return withAppTransaction(secondApp, scope, async (tx) => {
      const [row] = await tx<{ max: number }[]>`
        select coalesce(max(seq), 0)::int as max from app.audit_events
      `;
      return row!.max;
    });
  }

  async function auditAfter(scope: { orgId: string; communityId: string }, mark: number) {
    return withAppTransaction(
      secondApp,
      scope,
      (tx) =>
        tx<{ action: string; purpose: string; target_ids: string[] }[]>`
        select action, purpose, target_ids from app.audit_events where seq > ${mark} order by seq
      `,
    );
  }

  const UUID_ONLY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  it("pin 39 (database): a non-admin child write answers 403 and changes no child, and the denial row names the community", async () => {
    const scope = { orgId: orgIdA, communityId: communityIdA1 };
    const family = await seedFamily(scope, { child: true });
    const other = await seedFamily(scope, { child: false });
    const before = await childVersion(scope, family.childId!);

    // orgAdminToken holds people.manage and people.restricted.read, and is not a Community Admin.
    const res = await post(
      "/v1/households/members/minor/update",
      {
        communitySlug: slugA1,
        personId: family.childId,
        version: before,
        familyName: "Renamed",
      },
      orgAdminToken,
    );
    expect(res.status).toBe(403);
    expect(await res.text()).toBe("");
    expect(await childVersion(scope, family.childId!)).toBe(before);

    const moved = await post(
      "/v1/households/members/minor/move",
      {
        communitySlug: slugA1,
        personId: family.childId,
        version: before,
        targetHouseholdId: other.householdId,
        guardianId: other.firstAdultId,
      },
      orgAdminToken,
    );
    expect(moved.status).toBe(403);
    expect(await childVersion(scope, family.childId!)).toBe(before);

    const denial = await lastAudit(scope);
    expect(denial.action).toBe("people.permission.denied");
    expect(denial.target_ids).toEqual([orgIdA, communityIdA1]);
  });

  it("pin 40: every child route answers the same empty 404 for a child in the wrong state, a missing id, an adult and another organisation's child", async () => {
    const scopeA1 = { orgId: orgIdA, communityId: communityIdA1 };
    const scopeB1 = { orgId: orgIdB, communityId: communityIdB1 };
    // A hidden child (wrong for update, move and delete), a live child (wrong for restore).
    const hiddenFamily = await seedFamily(scopeA1, { child: true });
    await setChildHidden(scopeA1, hiddenFamily.childId!, true);
    const liveFamily = await seedFamily(scopeA1, { child: true });
    const target = await seedFamily(scopeA1, { child: false });
    const otherOrgFamily = await seedFamily(scopeB1, { child: true });

    const bodyFor = (pathName: string, personId: string) => {
      const base = { communitySlug: slugA1, personId, version: 1 };
      if (pathName.endsWith("/update")) {
        return { ...base, familyName: "Wexcombe" };
      }
      if (pathName.endsWith("/move")) {
        return {
          ...base,
          targetHouseholdId: target.householdId,
          guardianId: target.firstAdultId,
        };
      }
      return base;
    };

    // A positive control first: each route answers 200 for a child in the right state, so the 404s
    // below are real refusals and not a route that does not exist.
    const control = await seedFamily(scopeA1, { child: true });
    for (const pathName of [
      "/v1/households/members/minor/update",
      "/v1/households/members/minor/move",
      "/v1/households/members/minor/delete",
      "/v1/households/members/minor/restore",
    ]) {
      const version = await childVersion(scopeA1, control.childId!);
      const res = await post(
        pathName,
        { ...bodyFor(pathName, control.childId!), version },
        ownerA1Token,
      );
      expect(res.status, pathName).toBe(200);
    }

    const cases: Array<{ pathName: string; wrongState: string }> = [
      { pathName: "/v1/households/members/minor/update", wrongState: hiddenFamily.childId! },
      { pathName: "/v1/households/members/minor/move", wrongState: hiddenFamily.childId! },
      { pathName: "/v1/households/members/minor/delete", wrongState: hiddenFamily.childId! },
      { pathName: "/v1/households/members/minor/restore", wrongState: liveFamily.childId! },
    ];
    for (const { pathName, wrongState } of cases) {
      const ids = [wrongState, newId(), hiddenFamily.firstAdultId, otherOrgFamily.childId!];
      const answers = [];
      for (const personId of ids) {
        const res = await post(pathName, bodyFor(pathName, personId), ownerA1Token);
        answers.push(await answer(res));
      }
      for (const found of answers) {
        expect(found, pathName).toEqual(answers[0]);
      }
      expect(answers[0]!.status, pathName).toBe(404);
      expect(answers[0]!.body, pathName).toBe("");
    }
  });

  it("pin 44: every child action writes audit rows that carry ids only, and a refusal writes its denial row", async () => {
    const scope = { orgId: orgIdA, communityId: communityIdA1 };
    const family = await seedFamily(scope, { child: true });
    const target = await seedFamily(scope, { child: false });
    const childId = family.childId!;
    const forbidden = ["Zephyrine", "Wexcombe", "Zinnia", "Renamed"];

    const actions: Array<{ pathName: string; body: unknown; expected: string }> = [
      {
        pathName: "/v1/households/members/minor/update",
        body: { communitySlug: slugA1, personId: childId, version: 1, givenName: "Zinnia" },
        expected: "people.minor.updated",
      },
      {
        pathName: "/v1/households/members/minor/move",
        body: {
          communitySlug: slugA1,
          personId: childId,
          version: 2,
          targetHouseholdId: target.householdId,
          guardianId: target.firstAdultId,
        },
        expected: "people.minor.moved",
      },
      {
        pathName: "/v1/households/members/minor/delete",
        body: { communitySlug: slugA1, personId: childId, version: 3 },
        expected: "people.minor.deleted",
      },
      {
        pathName: "/v1/households/members/minor/restore",
        body: { communitySlug: slugA1, personId: childId, version: 4 },
        expected: "people.minor.restored",
      },
    ];

    for (const action of actions) {
      const mark = await auditMark(scope);
      const res = await post(action.pathName, action.body, ownerA1Token);
      expect(res.status, action.pathName).toBe(200);
      const text = await res.text();
      for (const word of forbidden) {
        expect(text).not.toContain(word);
      }
      const rows = await auditAfter(scope, mark);
      expect(
        rows.map((row) => row.action),
        action.pathName,
      ).toContain(action.expected);
      for (const row of rows) {
        for (const id of row.target_ids) {
          expect(id, action.pathName).toMatch(UUID_ONLY);
        }
        const dump = JSON.stringify(row);
        for (const word of forbidden) {
          expect(dump, action.pathName).not.toContain(word);
        }
      }
    }

    const mark = await auditMark(scope);
    const refused = await post(
      "/v1/households/members/minor/delete",
      { communitySlug: slugA1, personId: childId, version: 1 },
      orgAdminToken,
    );
    expect(refused.status).toBe(403);
    const denials = await auditAfter(scope, mark);
    expect(denials.length).toBe(1);
    expect(denials[0]!.action).toBe("people.permission.denied");
    expect(denials[0]!.target_ids).toEqual([orgIdA, communityIdA1]);
  });

  it("pin C1-M1b: a move from a stale version answers version_conflict, and the child stays in its family", async () => {
    const scope = { orgId: orgIdA, communityId: communityIdA1 };
    const family = await seedFamily(scope, { child: true });
    const other = await seedFamily(scope, { child: false });
    const childId = family.childId!;
    const edited = await post(
      "/v1/households/members/minor/update",
      { communitySlug: slugA1, personId: childId, version: 1, email: "c1.m1.child@example.test" },
      ownerA1Token,
    );
    expect(edited.status).toBe(200);
    expect(await childVersion(scope, childId)).toBe(2);

    // Version 1 is stale: the child is at version 2.
    const moved = await post(
      "/v1/households/members/minor/move",
      {
        communitySlug: slugA1,
        personId: childId,
        version: 1,
        targetHouseholdId: other.householdId,
        guardianId: other.firstAdultId,
      },
      ownerA1Token,
    );
    expect(moved.status).toBe(409);
    expect(await moved.text()).toBe('{"code":"version_conflict"}');
    expect(await childVersion(scope, childId)).toBe(2);
    const [home] = await withAppTransaction(
      secondApp,
      scope,
      (tx) =>
        tx<{ household_id: string }[]>`
          select household_id::text as household_id from app.persons where id = ${childId}::uuid
        `,
    );
    expect(home?.household_id).toBe(family.householdId);
  });

  it("pin C1-M3: a child's version in the family read is the one an action needs: after one edit it is 2, and an action sent with it succeeds", async () => {
    const scope = { orgId: orgIdA, communityId: communityIdA1 };
    const family = await seedFamily(scope, { child: true });
    const childId = family.childId!;
    expect(await childVersion(scope, childId)).toBe(1);
    const edited = await post(
      "/v1/households/members/minor/update",
      { communitySlug: slugA1, personId: childId, version: 1, email: "c1.m3.child@example.test" },
      ownerA1Token,
    );
    expect(edited.status).toBe(200);

    const read = await post(
      "/v1/households/read",
      { communitySlug: slugA1, householdId: family.householdId },
      ownerA1Token,
    );
    expect(read.status).toBe(200);
    const parsed = readHouseholdResponse.parse(await read.json());
    const child = parsed.minors.children?.find((entry) => entry.personId === childId);
    expect(child?.version).toBe(2);

    const second = await post(
      "/v1/households/members/minor/update",
      {
        communitySlug: slugA1,
        personId: childId,
        version: child!.version!,
        phone: "+61400555311",
      },
      ownerA1Token,
    );
    expect(second.status).toBe(200);
    expect(await childVersion(scope, childId)).toBe(3);
  });

  it("pin C1-M4: an edit sets gender, address, phone and email, and a second edit clears them, each field as sent", async () => {
    const scope = { orgId: orgIdA, communityId: communityIdA1 };
    const family = await seedFamily(scope, { child: true });
    const childId = family.childId!;
    const openAll = () =>
      withAppTransaction(secondApp, scope, async (tx) => ({
        email: await openMinorField(tx, kms, KEY_ARN, { personId: childId, field: "email" }),
        phone: await openMinorField(tx, kms, KEY_ARN, { personId: childId, field: "phone" }),
        gender: await openMinorField(tx, kms, KEY_ARN, { personId: childId, field: "gender" }),
        address: await openMinorField(tx, kms, KEY_ARN, { personId: childId, field: "address" }),
      }));

    const set = await post(
      "/v1/households/members/minor/update",
      {
        communitySlug: slugA1,
        personId: childId,
        version: 1,
        gender: "female",
        address: "12 Zephyr Lane",
        phone: "+61400555310",
        email: "c1.m4.child@example.test",
      },
      ownerA1Token,
    );
    expect(set.status).toBe(200);
    expect(await childVersion(scope, childId)).toBe(2);
    expect(await openAll()).toEqual({
      email: "c1.m4.child@example.test",
      phone: "61400555310",
      gender: "female",
      address: "12 Zephyr Lane",
    });

    const cleared = await post(
      "/v1/households/members/minor/update",
      {
        communitySlug: slugA1,
        personId: childId,
        version: 2,
        clear: ["email", "phone", "gender", "address"],
      },
      ownerA1Token,
    );
    expect(cleared.status).toBe(200);
    expect(await childVersion(scope, childId)).toBe(3);
    expect(await openAll()).toEqual({ email: null, phone: null, gender: null, address: null });
  });

  it("pin C1-L2: a refused child write is audited with the restricted purpose for a caller with people.manage, and with the manage purpose for one without it", async () => {
    const scope = { orgId: orgIdA, communityId: communityIdA1 };
    const family = await seedFamily(scope, { child: true });
    const body = {
      communitySlug: slugA1,
      personId: family.childId,
      version: await childVersion(scope, family.childId!),
      familyName: "Renamed",
    };
    const url = "/v1/households/members/minor/update";

    // orgAdminToken holds people.manage, so the denial's purpose is the restricted read.
    const withManage = await post(url, body, orgAdminToken);
    expect(withManage.status).toBe(403);
    expect((await lastAudit(scope)).action).toBe("people.permission.denied");
    expect((await lastAudit(scope)).purpose).toBe("people.restricted.read");

    // viewOnlyToken holds people.view only, so the denial's purpose is the manage permission.
    const withoutManage = await post(url, body, viewOnlyToken);
    expect(withoutManage.status).toBe(403);
    expect((await lastAudit(scope)).action).toBe("people.permission.denied");
    expect((await lastAudit(scope)).purpose).toBe("people.person.manage");
  });

  it("pin 59 (database): a child edit that clashes with a sibling's email answers {code} only, and a date of 18 or over answers {code}", async () => {
    const scope = { orgId: orgIdA, communityId: communityIdA1 };
    const family = await seedFamily(scope, { child: true });
    const second = await post(
      "/v1/households/members/add-minor",
      { ...addChildBody(family), communitySlug: slugA1, givenName: "Quillon" },
      ownerA1Token,
    );
    expect(second.status).toBe(201);
    const secondChild = ((await second.json()) as { personId: string }).personId;

    const first = await post(
      "/v1/households/members/minor/update",
      {
        communitySlug: slugA1,
        personId: family.childId,
        version: await childVersion(scope, family.childId!),
        email: "sibling.clash@example.test",
      },
      ownerA1Token,
    );
    expect(first.status).toBe(200);

    const clash = await post(
      "/v1/households/members/minor/update",
      {
        communitySlug: slugA1,
        personId: secondChild,
        version: await childVersion(scope, secondChild),
        email: "sibling.clash@example.test",
      },
      ownerA1Token,
    );
    expect(clash.status).toBe(409);
    expect(await clash.text()).toBe('{"code":"duplicate_contact"}');

    const adult = await post(
      "/v1/households/members/minor/update",
      {
        communitySlug: slugA1,
        personId: secondChild,
        version: await childVersion(scope, secondChild),
        dateOfBirth: "2000-01-01",
      },
      ownerA1Token,
    );
    expect(adult.status).toBe(422);
    expect(await adult.text()).toBe('{"code":"invalid_date"}');
  });

  describe("life event count on the family list", () => {
    type Listed = { householdId: string; lifeEventCount?: number };

    // A family with one event of its own and `adultEvents` events of its one adult.
    async function familyWithEvents(
      scope: { orgId: string; communityId: string },
      adultEvents: number,
    ): Promise<string> {
      return withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          const { householdId } = await createHousehold(tx, kms, KEY_ARN, {
            now,
            label: null,
            actorUserId: null,
          });
          const { personId } = await createPerson(tx, kms, KEY_ARN, {
            now,
            declaredAdult: true,
            householdId,
            dateOfBirth: null,
            givenName: "Counted",
            familyName: "Adult",
            email: null,
            phone: null,
            actorUserId: null,
          });
          const event = { title: "Parish record", type: "other", date: "2020-02-02" } as const;
          await createLifeEvent(tx, kms, KEY_ARN, {
            ...event,
            householdId,
            actorUserId: null,
            now,
          });
          for (let i = 0; i < adultEvents; i += 1) {
            await createLifeEvent(tx, kms, KEY_ARN, {
              ...event,
              personId,
              actorUserId: null,
              now,
            });
          }
          return householdId;
        }),
      );
    }

    async function listed(communitySlug: string, token: string): Promise<Listed[]> {
      const items: Listed[] = [];
      let cursor: string | null = null;
      do {
        const res: Response = await post(
          "/v1/households/list",
          { communitySlug, ...(cursor === null ? {} : { cursor }) },
          token,
        );
        expect(res.status).toBe(200);
        const page = (await res.json()) as { items: Listed[]; nextCursor: string | null };
        items.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor !== null);
      return items;
    }

    it("is absent for a caller with people.view and people.manage but not people.restricted.read", async () => {
      const householdId = await familyWithEvents({ orgId: orgIdA, communityId: communityIdA1 }, 1);

      for (const token of [manageOnlyToken, viewOnlyToken]) {
        const items = await listed(slugA1, token);
        expect(items.map((i) => i.householdId)).toContain(householdId);
        for (const item of items) {
          expect(item).not.toHaveProperty("lifeEventCount");
        }
      }

      // The same list, for a holder of people.restricted.read.
      for (const token of [orgAdminToken, ownerA1Token]) {
        const items = await listed(slugA1, token);
        expect(items.find((i) => i.householdId === householdId)!.lifeEventCount).toBe(2);
      }
    });

    it("counts each community's and organisation's own families", async () => {
      const own = [
        {
          slug: slugA1,
          token: ownerA1Token,
          scope: { orgId: orgIdA, communityId: communityIdA1 },
          adultEvents: 2,
        },
        {
          slug: slugA2,
          token: ownerA2Token,
          scope: { orgId: orgIdA, communityId: communityIdA2 },
          adultEvents: 3,
        },
        {
          slug: slugB1,
          token: ownerB1Token,
          scope: { orgId: orgIdB, communityId: communityIdB1 },
          adultEvents: 4,
        },
      ];
      const ids: string[] = [];
      for (const { scope, adultEvents } of own) {
        ids.push(await familyWithEvents(scope, adultEvents));
      }

      for (const [index, { slug, token, adultEvents }] of own.entries()) {
        const items = await listed(slug, token);
        const counted = items.filter((i) => ids.includes(i.householdId));
        expect(counted).toEqual([
          expect.objectContaining({
            householdId: ids[index],
            lifeEventCount: adultEvents + 1,
          }),
        ]);
      }
    });
  });
});
