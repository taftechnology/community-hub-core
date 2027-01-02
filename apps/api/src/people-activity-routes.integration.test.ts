import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner, createCustomRole, grantRole, linkUser } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  applyProductMigrations,
  newId,
  withAppTransaction,
  withDeletedItemsTransaction,
  type AppTransaction,
} from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createGroup } from "@community-hub/groups";
import { withRequest } from "@community-hub/kernel";
import {
  addAdult,
  createHousehold,
  createPerson,
  linkGuardian,
  recordPersonActivity,
  updatePerson,
} from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { peopleRoutes } from "./people-routes.js";
import { startServer } from "./server.js";
import { SUPPORT_SESSION_ROUTES } from "./support-actor.js";
import { signInWithTotpInProcess } from "./test-support/second-factor.js";

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

const API_HOSTNAME = "au.api.example.test";
const PORT = 18510;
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

function secretArn(name: string): string {
  return [
    "arn",
    "aws",
    "secretsmanager",
    "ap-southeast-2",
    ["12", "34", "56", "78", "90", "12"].join(""),
    `secret:${name}`,
  ].join(":");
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
      APP_SECRET_ARN: secretArn("app"),
      IDENTITY_SECRET_ARN: secretArn("identity"),
      PLATFORM_SECRET_ARN: secretArn("platform"),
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

// Fixture dates follow the real clock: adults about 40.
const NOW = new Date();

function yearsAgo(years: number): string {
  const date = new Date(NOW.getTime());
  date.setUTCFullYear(date.getUTCFullYear() - years);
  date.setUTCDate(date.getUTCDate() - 30);
  return date.toISOString().slice(0, 10);
}

const ADULT_DOB = yearsAgo(40);
const MINOR_DOB = yearsAgo(8);
const FAMILY_LABEL = "Quillonwick Zephyr Household";
const PHONE_VALUE = "+61400777124";

type Session = { userId: string; accessToken: string };
type Entry = {
  id: string;
  kind: string;
  detail: Record<string, unknown> | null;
  actorName: string | null;
  actorKind: string;
  occurredAt: string;
};

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("POST /v1/people/activity", () => {
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let server: Server;
  const userIds: string[] = [];

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  async function signIn(email: string): Promise<Session> {
    const session = await signInWithTotpInProcess(identity, kms, KEY_ARN, email, NOW);
    userIds.push(session.userId);
    return session;
  }

  function inScope<T>(
    scope: { orgId: string; communityId: string },
    run: (tx: AppTransaction) => Promise<T>,
  ): Promise<T> {
    return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, run));
  }

  beforeAll(async () => {
    const runtime = loadRuntime();
    identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    kms = createLocalKmsPort();
    await identity`delete from identity.identity_keys`;

    server = startServer({
      env: envFor(PORT),
      routes: peopleRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => NOW,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
      }),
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
    if (server) {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    }
    for (const uid of userIds) {
      await identity`delete from identity.backup_codes where user_id = ${uid}::uuid`;
      await identity`delete from identity.totp_credentials where user_id = ${uid}::uuid`;
      await identity`delete from identity.sessions where user_id = ${uid}::uuid`;
      await identity`delete from identity.users where id = ${uid}::uuid`;
    }
    await identity`delete from identity.identity_keys`;
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  });

  async function world(extra: readonly string[] = []) {
    const orgA = newId();
    const communityA = newId();
    const communityA2 = newId();
    const orgB = newId();
    const communityB = newId();
    const slugA = `act-a-${orgA.slice(-12)}`;
    const slugB = `act-b-${orgB.slice(-12)}`;
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgA}::uuid, ${slugA}, 'au', 'implicit'), (${orgB}::uuid, ${slugB}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values
          (${communityA}::uuid, ${orgA}::uuid, ${slugA}, 'au'),
          (${communityA2}::uuid, ${orgA}::uuid, ${`${slugA}-two`}, 'au'),
          (${communityB}::uuid, ${orgB}::uuid, ${slugB}, 'au')
      `;
    });
    const planKey = `synth_activity_plan_${orgA.slice(-12)}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: [
        { key: "people.directory", limit: null },
        ...extra.map((key) => ({ key: key as "module.forms", limit: null })),
      ],
    });
    await assignPlan(platform, { organisationId: orgA, planKey, now: NOW });
    await assignPlan(platform, { organisationId: orgB, planKey, now: NOW });
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values
        (${orgA}::uuid, 'self_serve', ${`cus_${newId().replaceAll("-", "")}`}, ${`sub_${newId().replaceAll("-", "")}`}, 'active'),
        (${orgB}::uuid, 'self_serve', ${`cus_${newId().replaceAll("-", "")}`}, ${`sub_${newId().replaceAll("-", "")}`}, 'active')
    `;

    const scopeA = { orgId: orgA, communityId: communityA };
    const scopeA2 = { orgId: orgA, communityId: communityA2 };
    const scopeB = { orgId: orgB, communityId: communityB };

    const owner = await signIn(`act-owner-${orgA.slice(-12)}@example.test`);
    await inScope(scopeA, (tx) =>
      bootstrapOwner(tx, { now: NOW, userId: owner.userId, actorUserId: owner.userId }),
    );
    const ownerB = await signIn(`act-owner-b-${orgB.slice(-12)}@example.test`);
    await inScope(scopeB, (tx) =>
      bootstrapOwner(tx, { now: NOW, userId: ownerB.userId, actorUserId: ownerB.userId }),
    );

    async function roleHolder(key: string, permissions: string[]): Promise<Session> {
      const session = await signIn(`act-${key}-${orgA.slice(-12)}@example.test`);
      await inScope(scopeA, async (tx) => {
        const role = await createCustomRole(tx, {
          now: NOW,
          key,
          name: `Role ${key}`,
          description: "People activity test role",
          permissions,
          actorUserId: owner.userId,
        });
        await addMember(tx, session.userId);
        await grantRole(tx, {
          now: NOW,
          userId: session.userId,
          roleKey: null,
          customRoleId: role.customRoleId,
          actorUserId: owner.userId,
        });
      });
      return session;
    }

    const viewer = await roleHolder("activity_viewer", ["people.view"]);
    const restricted = await roleHolder("activity_restricted", [
      "people.manage",
      "people.restricted.read",
    ]);
    const stranger = await signIn(`act-stranger-${orgA.slice(-12)}@example.test`);

    return {
      roleHolder,
      slugA,
      scopeA,
      scopeA2,
      scopeB,
      owner,
      ownerB,
      viewer,
      restricted,
      stranger,
    };
  }

  type World = Awaited<ReturnType<typeof world>>;

  async function adult(
    scope: { orgId: string; communityId: string },
    actorUserId: string,
    householdId: string | null = null,
    name = "Aurelia",
  ): Promise<string> {
    return inScope(scope, async (tx) => {
      const created = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: true,
        householdId,
        dateOfBirth: ADULT_DOB,
        givenName: name,
        familyName: "Marchetti",
        email: null,
        phone: null,
        actorUserId,
      });
      return created.personId;
    });
  }

  async function feed(
    w: World,
    token: string,
    personId: string,
  ): Promise<{ response: Response; items: Entry[] | null; text: string }> {
    const response = await post("/v1/people/activity", { communitySlug: w.slugA, personId }, token);
    const text = await response.text();
    return {
      response,
      text,
      items: response.status === 200 ? (JSON.parse(text) as { items: Entry[] }).items : null,
    };
  }

  it("pin 8: needs people.manage, answers an empty 403 to anyone else, and is no-store", async () => {
    const w = await world();
    const person = await adult(w.scopeA, w.owner.userId);

    for (const session of [w.viewer, w.stranger]) {
      const denied = await feed(w, session.accessToken, person);
      expect(denied.response.status).toBe(403);
      expect(denied.text).toBe("");
    }

    const allowed = await feed(w, w.owner.accessToken, person);
    expect(allowed.response.status).toBe(200);
    expect(allowed.response.headers.get("cache-control")).toBe("no-store");
    expect(allowed.items?.map((item) => item.kind)).toEqual(["created"]);

    const manager = await feed(w, w.restricted.accessToken, person);
    expect(manager.response.status).toBe(200);

    const noToken = await post("/v1/people/activity", { communitySlug: w.slugA, personId: person });
    expect(noToken.status).toBe(401);
    const strict = await post(
      "/v1/people/activity",
      { communitySlug: w.slugA, personId: person, limit: 5 },
      w.owner.accessToken,
    );
    expect(strict.status).toBe(400);
  });

  it("pin 9: a person in another organisation or another community, or that does not exist, answers an empty 404", async () => {
    const w = await world();
    const inCommunity = await adult(w.scopeA, w.owner.userId);
    const otherCommunity = await adult(w.scopeA2, w.owner.userId, null, "Benedikta");
    const otherOrg = await adult(w.scopeB, w.ownerB.userId, null, "Cassiopeia");

    expect((await feed(w, w.owner.accessToken, inCommunity)).response.status).toBe(200);
    const answers = [
      await feed(w, w.owner.accessToken, otherCommunity),
      await feed(w, w.owner.accessToken, otherOrg),
      await feed(w, w.owner.accessToken, newId()),
    ];
    for (const answer of answers) {
      expect(answer.response.status).toBe(404);
      expect(answer.text).toBe("");
    }
    // The three answers are indistinguishable.
    const lengths = new Set(answers.map((answer) => answer.response.headers.get("content-length")));
    expect(lengths.size).toBe(1);
  });

  it("pin 40: a minor answers an empty 404 and an adult guardian's feed holds no guardian kind", async () => {
    const w = await world();
    const { guardian, child } = await inScope(w.scopeA, async (tx) => {
      const household = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: FAMILY_LABEL,
        actorUserId: w.owner.userId,
      });
      const guardianPerson = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: true,
        householdId: household.householdId,
        dateOfBirth: ADULT_DOB,
        givenName: "Aurelia",
        familyName: "Marchetti",
        email: null,
        phone: null,
        actorUserId: w.owner.userId,
      });
      const childPerson = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: false,
        householdId: household.householdId,
        dateOfBirth: MINOR_DOB,
        givenName: "Zephyrine",
        familyName: "Marchetti",
        email: null,
        phone: null,
        actorUserId: w.owner.userId,
      });
      await linkGuardian(tx, {
        now: NOW,
        householdId: household.householdId,
        guardianPersonId: guardianPerson.personId,
        childPersonId: childPerson.personId,
        consent: true,
        pickup: true,
        view: true,
        manage: false,
        actorUserId: w.owner.userId,
      });
      return { guardian: guardianPerson.personId, child: childPerson.personId };
    });

    for (const session of [w.owner, w.restricted]) {
      const forChild = await feed(w, session.accessToken, child);
      expect(forChild.response.status).toBe(404);
      expect(forChild.text).toBe("");

      const forGuardian = await feed(w, session.accessToken, guardian);
      expect(forGuardian.response.status).toBe(200);
      expect(forGuardian.items?.map((item) => item.kind)).toEqual(["created"]);
      expect(forGuardian.text).not.toContain("guardian");
    }
  });

  it("pin 48: a guardian_linked or guardian_unlinked row on an adult is never returned by the activity route", async () => {
    const w = await world();
    const person = await adult(w.scopeA, w.owner.userId);
    // Guardian rows are normally written on the child's row. Written on an adult's row anyway
    // (the guardian kinds are legacy kinds, so the writer accepts them), the route still drops them.
    await inScope(w.scopeA, async (tx) => {
      await recordPersonActivity(tx, {
        personId: person,
        kind: "guardian_linked",
        actorUserId: w.owner.userId,
        now: new Date(NOW.getTime() + 1000),
        detail: null,
      });
      await recordPersonActivity(tx, {
        personId: person,
        kind: "updated",
        actorUserId: w.owner.userId,
        now: new Date(NOW.getTime() + 2000),
        detail: { fields: ["email"] },
      });
      await recordPersonActivity(tx, {
        personId: person,
        kind: "guardian_unlinked",
        actorUserId: w.owner.userId,
        now: new Date(NOW.getTime() + 3000),
        detail: null,
      });
    });

    const stored = await inScope(w.scopeA, async (tx) => {
      const rows = await tx<{ kind: string }[]>`
        select kind from app.person_activity where person_id = ${person}::uuid
      `;
      return rows.map((row) => row.kind).sort();
    });
    expect(stored).toEqual(["created", "guardian_linked", "guardian_unlinked", "updated"]);

    for (const session of [w.owner, w.restricted]) {
      const answer = await feed(w, session.accessToken, person);
      expect(answer.response.status).toBe(200);
      const kinds = (answer.items ?? []).map((item) => item.kind);
      expect(kinds).not.toContain("guardian_linked");
      expect(kinds).not.toContain("guardian_unlinked");
      expect(answer.text).not.toContain("guardian");
      expect(kinds).toEqual(["updated", "created"]);
    }
  });

  it("pin 39: shows kinds, field names, group names and who, never a family label or a value", async () => {
    const w = await world();
    const linked = await adult(w.scopeA, w.owner.userId, null, "Linnea");
    await inScope(w.scopeA, (tx) =>
      linkUser(tx, {
        now: NOW,
        userId: w.owner.userId,
        personId: linked,
        actorUserId: w.owner.userId,
      }),
    );

    const subject = await inScope(w.scopeA, async (tx) => {
      const household = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: FAMILY_LABEL,
        actorUserId: w.owner.userId,
      });
      const joined = await addAdult(tx, kms, KEY_ARN, {
        now: new Date(NOW.getTime() + 1000),
        householdId: household.householdId,
        givenName: "Benedikta",
        familyName: "Marchetti",
        email: null,
        phone: null,
        dateOfBirth: ADULT_DOB,
        actorUserId: w.owner.userId,
      });
      await updatePerson(tx, kms, KEY_ARN, {
        personId: joined.personId,
        version: 1,
        changes: { phone: PHONE_VALUE },
        actorUserId: w.viewer.userId,
        now: new Date(NOW.getTime() + 2000),
      });
      const group = await createGroup(tx, {
        name: "Parish Choir",
        kind: "group",
        now: NOW,
        actorUserId: w.owner.userId,
      });
      await recordPersonActivity(tx, {
        personId: joined.personId,
        kind: "group_added",
        actorUserId: w.owner.userId,
        now: new Date(NOW.getTime() + 3000),
        detail: { groupId: group.id },
      });
      await recordPersonActivity(tx, {
        personId: joined.personId,
        kind: "group_role_changed",
        actorUserId: null,
        now: new Date(NOW.getTime() + 4000),
        detail: { groupId: group.id, role: "leader" },
      });
      // A group that no longer exists in this community.
      await recordPersonActivity(tx, {
        personId: joined.personId,
        kind: "group_removed",
        actorUserId: null,
        now: new Date(NOW.getTime() + 5000),
        detail: { groupId: newId() },
      });
      return { personId: joined.personId, householdId: household.householdId };
    });

    for (const session of [w.owner, w.restricted]) {
      const answer = await feed(w, session.accessToken, subject.personId);
      expect(answer.response.status).toBe(200);
      const items = answer.items ?? [];
      // Newest first.
      expect(items).toHaveLength(6);
      expect(items.slice(0, 4).map((item) => item.kind)).toEqual([
        "group_removed",
        "group_role_changed",
        "group_added",
        "updated",
      ]);
      // addAdult writes these two at one instant, so the id tie-break leaves their order random.
      expect(
        items
          .slice(4)
          .map((item) => item.kind)
          .sort(),
      ).toEqual(["created", "household_joined"]);

      const byKind = (kind: string): Entry => {
        const found = items.find((item) => item.kind === kind);
        if (found === undefined) {
          throw new Error(`no ${kind} entry`);
        }
        return found;
      };

      expect(byKind("created")).toMatchObject({
        actorName: "Linnea Marchetti",
        actorKind: "staff",
      });
      expect(byKind("household_joined").detail).toEqual({ householdId: subject.householdId });
      expect(byKind("updated")).toMatchObject({
        detail: { fields: ["phone"] },
        actorName: null,
        actorKind: "staff",
      });
      expect(byKind("group_added")).toMatchObject({
        detail: { groupName: "Parish Choir" },
        actorName: "Linnea Marchetti",
        actorKind: "staff",
      });
      expect(byKind("group_role_changed")).toMatchObject({
        detail: { groupName: "Parish Choir", role: "leader" },
        actorName: null,
        actorKind: "system",
      });
      expect(byKind("group_removed")).toMatchObject({
        detail: { groupName: null },
        actorKind: "system",
      });

      // No family label and no value, whoever asks (restricted holder included).
      expect(answer.text).not.toContain(FAMILY_LABEL);
      expect(answer.text).not.toContain("Quillonwick");
      expect(answer.text).not.toContain(PHONE_VALUE);
      expect(answer.text.toLowerCase()).not.toContain("label");
      for (const item of items) {
        expect(Object.keys(item).sort()).toEqual([
          "actorKind",
          "actorName",
          "detail",
          "id",
          "kind",
          "occurredAt",
        ]);
      }
    }
  });

  it("pin 37: joins the event title live in this community only, and shows 'an event' for a deleted or foreign event", async () => {
    const w = await world();
    const person = await adult(w.scopeA, w.owner.userId, null, "Rosalind");

    async function plantEvent(
      scope: { orgId: string; communityId: string },
      title: string,
    ): Promise<string> {
      const id = newId();
      await inScope(scope, async (tx) => {
        await tx`
          insert into app.events (
            org_id, community_id, id, title, description, categories, tags,
            start_date, start_time, end_date, end_time, location_type,
            address, city, state, postcode, require_rsvp, status, publish_at, views,
            author_user_id, created_at, updated_at
          ) values (
            ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${id}::uuid, ${title}, 'Description',
            array['Social']::text[], array[]::text[],
            '2027-03-01'::date, '10:00'::time, '2027-03-01'::date, '12:00'::time, 'physical',
            '12 Church St', 'Sydney', 'NSW', '2000', true, 'published', ${NOW}, 0,
            ${w.owner.userId}::uuid, ${NOW}, ${NOW}
          )
        `;
      });
      return id;
    }

    const own = await plantEvent(w.scopeA, "Harvest Supper");
    const other = await plantEvent(w.scopeA2, "Sibling Community Gala");
    const foreign = await plantEvent(w.scopeB, "Other Organisation Picnic");
    const gone = await plantEvent(w.scopeA, "Soon Deleted Fete");

    await inScope(w.scopeA, async (tx) => {
      let tick = 1;
      for (const eventId of [own, other, foreign, gone]) {
        await recordPersonActivity(tx, {
          personId: person,
          kind: "event_rsvp",
          actorUserId: w.owner.userId,
          now: new Date(NOW.getTime() + 1000 * tick++),
          detail: { eventId, action: "added", source: "staff" },
        });
      }
    });

    const titleFor = (items: Entry[] | null, eventId: string): unknown =>
      (items ?? []).find((item) => item.detail?.eventId === eventId)?.detail?.eventTitle;

    const first = await feed(w, w.owner.accessToken, person);
    expect(first.response.status).toBe(200);
    expect(titleFor(first.items, own)).toBe("Harvest Supper");
    expect(titleFor(first.items, gone)).toBe("Soon Deleted Fete");
    // Another community's event and another organisation's event are never resolved.
    expect(titleFor(first.items, other)).toBe("an event");
    expect(titleFor(first.items, foreign)).toBe("an event");
    expect(first.text).not.toContain("Sibling Community Gala");
    expect(first.text).not.toContain("Other Organisation Picnic");

    // Rename: the line shows the new title. Delete: it shows "an event".
    await inScope(w.scopeA, async (tx) => {
      await tx`update app.events set title = 'Harvest Supper Renamed' where id = ${own}::uuid`;
      await tx`delete from app.events where id = ${gone}::uuid`;
    });
    const second = await feed(w, w.owner.accessToken, person);
    expect(titleFor(second.items, own)).toBe("Harvest Supper Renamed");
    expect(titleFor(second.items, gone)).toBe("an event");
    expect(second.text).not.toContain("Soon Deleted Fete");

    // In the Deleted list it is "an event" too, and restoring brings the title back.
    const scope = { orgId: w.scopeA.orgId, communityId: w.scopeA.communityId };
    await withDeletedItemsTransaction(app, scope, async (tx) => {
      await tx`
        update app.events set deleted_at = now(), deleted_by = ${w.owner.userId}::uuid
        where id = ${own}::uuid
      `;
    });
    expect(titleFor((await feed(w, w.owner.accessToken, person)).items, own)).toBe("an event");
    await withDeletedItemsTransaction(app, scope, async (tx) => {
      await tx`update app.events set deleted_at = null, deleted_by = null where id = ${own}::uuid`;
    });
    expect(titleFor((await feed(w, w.owner.accessToken, person)).items, own)).toBe(
      "Harvest Supper Renamed",
    );

    // Storage half: the title is never in the stored detail.
    const stored = await inScope(
      w.scopeA,
      (tx) =>
        tx<{ detail: unknown }[]>`
        select detail from app.person_activity where person_id = ${person}::uuid and kind = 'event_rsvp'
      `,
    );
    expect(stored).toHaveLength(4);
    for (const row of stored) {
      const detail = (typeof row.detail === "string" ? JSON.parse(row.detail) : row.detail) as {
        [key: string]: unknown;
      };
      expect(Object.keys(detail).sort()).toEqual(["action", "eventId", "source"]);
    }
  });

  // An adult's or a child's submission of a new form, inserted past row level security: the route
  // reads only the form's title, so the answers are stand-in bytes.
  async function plantSubmission(
    scope: { orgId: string; communityId: string },
    title: string,
    options: { child?: boolean } = {},
  ): Promise<string> {
    const direct = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    try {
      const formId = newId();
      const versionId = newId();
      const id = newId();
      const blob = Buffer.from("0123456789abcdef0123456789abcdef");
      await direct`
        insert into app.forms (org_id, community_id, id, slug, title, status, created_by, created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${formId}, ${`form-${formId.slice(-12)}`},
          ${title}, 'active', ${newId()}, now(), now())
      `;
      await direct`
        insert into app.form_versions (org_id, community_id, id, form_id, number, state, definition, settings, created_at)
        values (${scope.orgId}, ${scope.communityId}, ${versionId}, ${formId}, 1, 'published',
          '{}'::jsonb, '{}'::jsonb, now())
      `;
      await direct`
        insert into app.form_submissions
          (org_id, community_id, id, form_id, version_id, reference, token, is_minor, submitted_at, answers, child_answers)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${formId}, ${versionId}, ${id.slice(-12)},
          ${newId()}, ${options.child ?? false}, now(), ${options.child ? null : blob},
          ${options.child ? blob : null})
      `;
      return id;
    } finally {
      await direct.end({ timeout: 1 });
    }
  }

  async function formLine(
    scope: { orgId: string; communityId: string },
    personId: string,
    submissionId: string,
  ): Promise<void> {
    await inScope(scope, (tx) =>
      recordPersonActivity(tx, {
        personId,
        kind: "form_submission",
        actorUserId: null,
        now: new Date(NOW.getTime() + 1000),
        detail: { submissionId },
      }),
    );
  }

  const formDetails = (items: Entry[] | null) =>
    (items ?? []).filter((item) => item.kind === "form_submission").map((item) => item.detail);

  it("names a submitted form to holders of enquiries.view only, and only while the submission exists", async () => {
    const w = await world(["module.forms"]);
    const person = await adult(w.scopeA, w.owner.userId);
    const submissionId = await plantSubmission(w.scopeA, "Help with rent");
    await formLine(w.scopeA, person, submissionId);
    const reader = await w.roleHolder("activity_reader", ["people.manage", "enquiries.view"]);

    for (const session of [w.owner, reader]) {
      const answer = await feed(w, session.accessToken, person);
      expect(formDetails(answer.items)).toEqual([{ submissionId, formTitle: "Help with rent" }]);
      const line = answer.items?.find((item) => item.kind === "form_submission");
      expect(line).toMatchObject({ actorKind: "system", actorName: null });
    }

    const without = await feed(w, w.restricted.accessToken, person);
    expect(without.response.status).toBe(200);
    expect(formDetails(without.items)).toEqual([{ submissionId }]);
    expect(without.text).not.toContain("Help with rent");

    const direct = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    try {
      // A deleted form's title is not named, and is again after a restore (ADR 0056).
      const ofForm = direct`select form_id from app.form_submissions where id = ${submissionId}::uuid`;
      await direct`
        update app.forms set deleted_at = now(), deleted_by = ${newId()}::uuid
        where id = (${ofForm})
      `;
      const hidden = await feed(w, w.owner.accessToken, person);
      expect(formDetails(hidden.items)).toEqual([{ submissionId }]);
      expect(hidden.text).not.toContain("Help with rent");
      await direct`
        update app.forms set deleted_at = null, deleted_by = null
        where id = (select form_id from app.form_submissions where id = ${submissionId}::uuid)
      `;
      const back = await feed(w, w.owner.accessToken, person);
      expect(formDetails(back.items)).toEqual([{ submissionId, formTitle: "Help with rent" }]);
      await direct`delete from app.form_submissions where id = ${submissionId}::uuid`;
    } finally {
      await direct.end({ timeout: 1 });
    }
    const after = await feed(w, w.owner.accessToken, person);
    expect(formDetails(after.items)).toEqual([{ submissionId }]);
    expect(after.text).not.toContain("Help with rent");

    // The title is never stored.
    const stored = await inScope(
      w.scopeA,
      (tx) =>
        tx<{ text: string }[]>`
        select detail::text as text from app.person_activity
        where person_id = ${person}::uuid and kind = 'form_submission'
      `,
    );
    expect(stored.map((row) => row.text).join()).not.toContain("Help with rent");
  });

  it("shows the volunteer lines to holders of volunteers.manage only", async () => {
    const w = await world();
    const person = await adult(w.scopeA, w.owner.userId);
    const kinds = [
      "volunteer_added",
      "volunteer_approved",
      "volunteer_rejected",
      "volunteer_archived",
    ] as const;
    const volunteerId = newId();
    await inScope(w.scopeA, async (tx) => {
      for (const kind of kinds) {
        await recordPersonActivity(tx, {
          personId: person,
          kind,
          actorUserId: null,
          now: NOW,
          detail: { volunteerId },
        });
      }
    });
    const coordinator = await w.roleHolder("activity_coordinator", [
      "people.manage",
      "volunteers.manage",
    ]);

    for (const session of [w.owner, coordinator]) {
      const answer = await feed(w, session.accessToken, person);
      const seen = answer.items?.map((item) => item.kind) ?? [];
      expect(seen.filter((kind) => kind.startsWith("volunteer_")).sort()).toEqual(
        [...kinds].sort(),
      );
    }
    const without = await feed(w, w.restricted.accessToken, person);
    expect(without.response.status).toBe(200);
    expect(without.items?.map((item) => item.kind)).toEqual(["created"]);
    expect(without.text).not.toContain(volunteerId);
  });

  it("names no form in a community without module.forms", async () => {
    const w = await world();
    const person = await adult(w.scopeA, w.owner.userId);
    const submissionId = await plantSubmission(w.scopeA, "Help with rent");
    await formLine(w.scopeA, person, submissionId);
    const answer = await feed(w, w.owner.accessToken, person);
    expect(answer.response.status).toBe(200);
    expect(formDetails(answer.items)).toEqual([{ submissionId }]);
    expect(answer.text).not.toContain("Help with rent");
  });

  it("names no form of another community and none for a child's submission, whatever a line says", async () => {
    const w = await world(["module.forms"]);
    const person = await adult(w.scopeA, w.owner.userId);
    const lines = [
      await plantSubmission(w.scopeA2, "Sibling Community Form"),
      await plantSubmission(w.scopeB, "Other Organisation Form"),
      await plantSubmission(w.scopeA, "Child Form", { child: true }),
    ];
    for (const submissionId of lines) {
      await formLine(w.scopeA, person, submissionId);
    }
    const answer = await feed(w, w.owner.accessToken, person);
    expect(formDetails(answer.items)).toHaveLength(3);
    expect(answer.text).not.toContain("formTitle");
    for (const title of ["Sibling Community Form", "Other Organisation Form", "Child Form"]) {
      expect(answer.text).not.toContain(title);
    }
  });

  it("answers a newsletter line with the sign-up's id only", async () => {
    const w = await world();
    const person = await adult(w.scopeA, w.owner.userId);
    const signUpId = newId();
    await inScope(w.scopeA, (tx) =>
      recordPersonActivity(tx, {
        personId: person,
        kind: "newsletter_signed_up",
        actorUserId: null,
        now: new Date(NOW.getTime() + 1000),
        detail: { signUpId },
      }),
    );
    const answer = await feed(w, w.restricted.accessToken, person);
    expect(answer.items?.[0]).toMatchObject({
      kind: "newsletter_signed_up",
      detail: { signUpId },
      actorKind: "system",
    });
  });

  async function family(
    w: World,
    token: string,
    personId: string,
  ): Promise<{ response: Response; text: string }> {
    const response = await post("/v1/people/family", { communitySlug: w.slugA, personId }, token);
    return { response, text: await response.text() };
  }

  async function household(
    scope: { orgId: string; communityId: string },
    actorUserId: string,
    label: string | null,
  ): Promise<string> {
    return inScope(scope, async (tx) => {
      const created = await createHousehold(tx, kms, KEY_ARN, { now: NOW, label, actorUserId });
      return created.householdId;
    });
  }

  function familyReads(scope: { orgId: string; communityId: string }, actorId: string) {
    return inScope(
      scope,
      (tx) =>
        tx<{ target_ids: string[] }[]>`
          select target_ids from app.audit_events
          where actor_id = ${actorId}::uuid and action = 'people.household.read'
          order by occurred_at, id
        `,
    );
  }

  function familyRefusals(scope: { orgId: string; communityId: string }, actorId: string) {
    return inScope(
      scope,
      (tx) =>
        tx<{ actor_kind: string; purpose: string; target_ids: string[] }[]>`
          select actor_kind, purpose, target_ids from app.audit_events
          where actor_id = ${actorId}::uuid and action = 'people.permission.denied'
          order by occurred_at, id
        `,
    );
  }

  const FAMILY = ["people.households"];

  it("family: answers the label, or no label, or no family, and audits a family it opened", async () => {
    const w = await world(FAMILY);
    const named = await household(w.scopeA, w.owner.userId, FAMILY_LABEL);
    const unnamed = await household(w.scopeA, w.owner.userId, null);
    const gone = await household(w.scopeA, w.owner.userId, FAMILY_LABEL);
    const inNamed = await adult(w.scopeA, w.owner.userId, named);
    const inUnnamed = await adult(w.scopeA, w.owner.userId, unnamed, "Benedetta");
    const inGone = await adult(w.scopeA, w.owner.userId, gone, "Cosima");
    const alone = await adult(w.scopeA, w.owner.userId, null, "Delphine");
    await inScope(
      w.scopeA,
      (tx) =>
        tx`update app.households set deleted_at = now(), deleted_by = ${w.owner.userId}::uuid where id = ${gone}::uuid`,
    );

    for (const session of [w.owner, w.restricted]) {
      for (const [personId, expected] of [
        [inNamed, { family: { label: FAMILY_LABEL } }],
        [inUnnamed, { family: { label: null } }],
        [alone, { family: null }],
        [inGone, { family: null }],
      ] as const) {
        const answer = await family(w, session.accessToken, personId);
        expect(answer.response.status).toBe(200);
        expect(answer.response.headers.get("cache-control")).toBe("no-store");
        expect(JSON.parse(answer.text)).toEqual(expected);
      }
      expect((await familyReads(w.scopeA, session.userId)).map((row) => row.target_ids)).toEqual([
        [named, inNamed],
        [unnamed, inUnnamed],
      ]);
    }
  });

  it("family: a child, a deleted, another community's and an unknown contact answer the same empty 404 and the same refusal row", async () => {
    const w = await world(FAMILY);
    const home = await household(w.scopeA, w.owner.userId, FAMILY_LABEL);
    const child = await inScope(w.scopeA, async (tx) => {
      const created = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: false,
        householdId: home,
        dateOfBirth: MINOR_DOB,
        givenName: "Zephyrine",
        familyName: "Marchetti",
        email: null,
        phone: null,
        actorUserId: w.owner.userId,
      });
      return created.personId;
    });
    const deleted = await adult(w.scopeA, w.owner.userId, home, "Benedetta");
    await inScope(
      w.scopeA,
      (tx) => tx`
        update app.persons set deleted_at = now(), deleted_by = ${w.owner.userId}::uuid
        where id = ${deleted}::uuid
      `,
    );
    const sibling = await adult(w.scopeA2, w.owner.userId);
    const foreign = await adult(w.scopeB, w.ownerB.userId);
    const present = await adult(w.scopeA, w.owner.userId, home, "Cosima");

    for (const session of [w.owner, w.restricted]) {
      // A read that answers writes no refusal.
      expect((await family(w, session.accessToken, present)).response.status).toBe(200);
      expect(await familyRefusals(w.scopeA, session.userId)).toEqual([]);

      const refused = [child, deleted, sibling, foreign, newId()];
      for (const personId of refused) {
        const answer = await family(w, session.accessToken, personId);
        expect(answer.response.status).toBe(404);
        expect(answer.text).toBe("");
        expect(answer.response.headers.get("cache-control")).toBe("no-store");
      }
      expect(await familyRefusals(w.scopeA, session.userId)).toEqual(
        refused.map((personId) => ({
          actor_kind: "user",
          purpose: "people.restricted.read",
          target_ids: [personId],
        })),
      );
      expect((await familyReads(w.scopeA, session.userId)).map((row) => row.target_ids)).toEqual([
        [home, present],
      ]);
    }
  });

  it("family: needs people.restricted.read, and a refusal is audited", async () => {
    const w = await world(FAMILY);
    const home = await household(w.scopeA, w.owner.userId, FAMILY_LABEL);
    const person = await adult(w.scopeA, w.owner.userId, home);
    const manager = await w.roleHolder("family_manager", ["people.view", "people.manage"]);

    for (const session of [w.viewer, manager, w.stranger]) {
      const answer = await family(w, session.accessToken, person);
      expect(answer.response.status).toBe(403);
      expect(answer.text).toBe("");
      expect(await familyReads(w.scopeA, session.userId)).toEqual([]);
    }
    const refused = await inScope(
      w.scopeA,
      (tx) =>
        tx<{ purpose: string }[]>`
          select purpose from app.audit_events
          where actor_id = ${manager.userId}::uuid and action = 'people.permission.denied'
        `,
    );
    expect(refused.map((row) => row.purpose)).toEqual(["people.restricted.read"]);
    expect((await family(w, "not-a-token", person)).response.status).toBe(401);
  });

  it("family: needs people.households, and no support session may call it", async () => {
    const w = await world();
    const home = await household(w.scopeA, w.owner.userId, FAMILY_LABEL);
    const person = await adult(w.scopeA, w.owner.userId, home);
    const answer = await family(w, w.owner.accessToken, person);
    expect(answer.response.status).toBe(403);
    expect(answer.text).not.toContain(FAMILY_LABEL);
    expect(await familyReads(w.scopeA, w.owner.userId)).toEqual([]);
    expect(SUPPORT_SESSION_ROUTES.has("POST /v1/people/family")).toBe(false);
  });

  it("answers at most 100 entries, newest first", async () => {
    const w = await world();
    const person = await adult(w.scopeA, w.owner.userId);
    await inScope(w.scopeA, async (tx) => {
      for (let index = 0; index < 105; index += 1) {
        await recordPersonActivity(tx, {
          personId: person,
          kind: "updated",
          actorUserId: null,
          now: new Date(NOW.getTime() + (index + 1) * 1000),
          detail: { fields: ["email"] },
        });
      }
    });
    const answer = await feed(w, w.owner.accessToken, person);
    expect(answer.items).toHaveLength(100);
    const times = (answer.items ?? []).map((item) => Date.parse(item.occurredAt));
    expect(times).toEqual([...times].sort((left, right) => right - left));
    expect(times[0]).toBe(NOW.getTime() + 105 * 1000);
  });
});
