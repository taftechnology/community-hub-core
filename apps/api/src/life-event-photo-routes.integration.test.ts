import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner, createCustomRole, grantRole } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import {
  createLifeEventResponse,
  listFamilyLifeEventsResponse,
  listLifeEventPhotosResponse,
  listLifeEventsResponse,
} from "@community-hub/contracts/life-events";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createFilesService, uploadKey } from "@community-hub/files";
import { FakeObjectStore, FakePublicFileCdn, jpeg } from "@community-hub/files/test-support";
import { withRequest } from "@community-hub/kernel";
import { addMinor, createHousehold, createPerson } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { filesRoutes } from "./files-routes.js";
import { lifeEventRoutes, type LifeEventDeps } from "./life-event-routes.js";
import { startServer } from "./server.js";
import { signInWithTotpInProcess } from "./test-support/second-factor.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

const API_HOSTNAME = "au.api.example.test";
const PORT = 18574;
const REQUEST_ID = "88888888-8888-4888-8888-888888888888";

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

async function answer(response: Response): Promise<{ status: number; text: string }> {
  return { status: response.status, text: await response.text() };
}

type Session = { userId: string; accessToken: string };
type Org = { orgId: string; communityId: string; slug: string; owner: Session };
type Logged = { message: string; fields?: Record<string, unknown> | undefined };

const CREATE = "/v1/people/life-events/create";
const UPDATE = "/v1/people/life-events/update";
const LIST = "/v1/people/life-events/list";
const PHOTOS = "/v1/people/life-events/photos";
const UPLOADS = "/v1/files/uploads";
const COMPLETE = "/v1/files/uploads/complete";
const NOT_FOUND = { status: 404, text: "" };

const EVENT = { title: "Harbour wedding", type: "marriage", date: "2020-02-02" } as const;

describe("life event photo routes against a real database", () => {
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let server: Server;
  let counter = 0;
  const userIds: string[] = [];
  const logs: Logged[] = [];

  const now = new Date("2026-11-20T10:00:00.000Z");
  const store = new FakeObjectStore();
  const cdn = new FakePublicFileCdn();
  const filesFor = (sql: unknown) =>
    createFilesService({ sql: sql as typeof app, store, cdn, now: () => now });

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  const log = (message: string, fields?: Record<string, unknown>) => {
    logs.push({ message, ...(fields === undefined ? {} : { fields }) });
  };

  function deps(files: typeof filesFor | undefined): LifeEventDeps {
    return {
      checkout,
      kms,
      keyArn: KEY_ARN,
      now: () => now,
      apiHostname: API_HOSTNAME,
      log,
      guardLog: log,
      files,
    };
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
      routes: [
        ...lifeEventRoutes(deps(filesFor)),
        ...filesRoutes({ ...deps(filesFor), files: filesFor }),
      ],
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

  async function signIn(email: string): Promise<Session> {
    const session = await signInWithTotpInProcess(identity, kms, KEY_ARN, email, now);
    userIds.push(session.userId);
    return session;
  }

  async function createOrg(
    entitlements: string[] = ["people.directory", "people.households"],
  ): Promise<Org> {
    counter += 1;
    const orgId = newId();
    const communityId = newId();
    const slug = `lep-${counter}-${orgId.slice(-8)}`;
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
    const planKey = `lep_plan_${counter}_${orgId.slice(-8)}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: entitlements.map((key) => ({ key, limit: null })),
    });
    await assignPlan(platform, { organisationId: orgId, planKey, now });
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${orgId}::uuid, 'self_serve', ${`cus_${newId().replaceAll("-", "")}`},
        ${`sub_${newId().replaceAll("-", "")}`}, 'active')
    `;
    const owner = await signIn(`owner-${counter}-${orgId.slice(-8)}@example.test`);
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId, communityId }, (tx) =>
        bootstrapOwner(tx, { now, userId: owner.userId, actorUserId: owner.userId }),
      ),
    );
    return { orgId, communityId, slug, owner };
  }

  const scopeOf = (org: Org) => ({ orgId: org.orgId, communityId: org.communityId });

  async function customCaller(org: Org, permissions: string[]): Promise<Session> {
    counter += 1;
    const session = await signIn(`caller-${counter}-${org.orgId.slice(-8)}@example.test`);
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scopeOf(org), async (tx) => {
        const key = `r_${counter}_${newId().replaceAll("-", "").slice(-8)}`;
        const role = await createCustomRole(tx, {
          now,
          key,
          name: `Role ${key}`,
          description: "Photo routes test role",
          permissions,
          actorUserId: org.owner.userId,
        });
        await addMember(tx, session.userId);
        await grantRole(tx, {
          now,
          userId: session.userId,
          roleKey: null,
          customRoleId: role.customRoleId,
          actorUserId: org.owner.userId,
        });
      }),
    );
    return session;
  }

  async function people(org: Org) {
    return withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scopeOf(org), async (tx) => {
        const { householdId } = await createHousehold(tx, kms, KEY_ARN, {
          now,
          label: "Synthetic Family",
          actorUserId: org.owner.userId,
        });
        const adult = await createPerson(tx, kms, KEY_ARN, {
          now,
          declaredAdult: true,
          householdId,
          dateOfBirth: null,
          givenName: "Parent",
          familyName: "Synthetic",
          email: null,
          phone: null,
          actorUserId: org.owner.userId,
        });
        const child = await addMinor(tx, kms, KEY_ARN, {
          now,
          householdId,
          guardianId: adult.personId,
          dateOfBirth: "2018-05-05",
          givenName: "Child",
          familyName: "Synthetic",
          actorUserId: org.owner.userId,
        });
        return { householdId, adultId: adult.personId, childId: child.personId };
      }),
    );
  }

  // An upload through the two routes, as the browser does it.
  async function upload(org: Org, token = org.owner.accessToken): Promise<string> {
    const picture = jpeg();
    const started = await post(
      UPLOADS,
      {
        communitySlug: org.slug,
        purpose: "life_event_photo",
        contentType: "image/jpeg",
        size: picture.length,
      },
      token,
    );
    expect(started.status).toBe(200);
    const { uploadId } = (await started.json()) as { uploadId: string };
    store.put(uploadKey(scopeOf(org), uploadId), picture, "image/jpeg");
    const done = await post(COMPLETE, { communitySlug: org.slug, uploadId }, token);
    expect(done.status).toBe(200);
    return uploadId;
  }

  async function create(
    org: Org,
    subject: { householdId: string } | { personId: string },
    extra: object = {},
    token = org.owner.accessToken,
  ): Promise<Response> {
    return post(CREATE, { communitySlug: org.slug, ...subject, ...EVENT, ...extra }, token);
  }

  async function createdEvent(
    org: Org,
    subject: { householdId: string } | { personId: string },
    extra: object = {},
  ): Promise<string> {
    const response = await create(org, subject, extra);
    expect(response.status).toBe(201);
    return createLifeEventResponse.parse(await response.json()).eventId;
  }

  async function update(
    org: Org,
    eventId: string,
    version: number,
    extra: object = {},
    token = org.owner.accessToken,
  ): Promise<Response> {
    return post(UPDATE, { communitySlug: org.slug, eventId, version, ...EVENT, ...extra }, token);
  }

  async function photosOf(org: Org, eventId: string, token = org.owner.accessToken) {
    return post(PHOTOS, { communitySlug: org.slug, eventId }, token);
  }

  async function audits(org: Org, action: string) {
    return withAppTransaction(
      app,
      scopeOf(org),
      (tx) => tx<{ purpose: string; target_ids: string[] }[]>`
        select purpose, target_ids from app.audit_events where action = ${action}
      `,
    );
  }

  const withPhotos = (...photos: string[]) => ({ photos, noChildrenConfirmed: true });

  describe("saving", () => {
    it("creates, reorders and removes, and never answers what it removed", async () => {
      const org = await createOrg();
      const { adultId } = await people(org);
      const first = await upload(org);
      const second = await upload(org);
      const eventId = await createdEvent(org, { personId: adultId }, withPhotos(first, second));

      // Reordering asks for no confirmation.
      const reordered = await update(org, eventId, 1, { photos: [second, first] });
      expect(await answer(reordered)).toEqual({ status: 200, text: '{"version":2}' });

      const removed = await update(org, eventId, 2, { photos: [first] });
      expect(await answer(removed)).toEqual({ status: 200, text: '{"version":3}' });
      expect([...store.objects.keys()].filter((key) => key.endsWith(second))).toEqual([]);

      const kept = await update(org, eventId, 3);
      expect(kept.status).toBe(200);
      const read = await photosOf(org, eventId);
      expect(listLifeEventPhotosResponse.parse(await read.json()).photos).toEqual([
        { fileId: first, url: "https://download.invalid/signed" },
      ]);
    });

    it("answers 422 with the one code and nothing else", async () => {
      const org = await createOrg();
      const { householdId, childId } = await people(org);
      const fileId = await upload(org);
      const eventId = await createdEvent(org, { householdId });
      const childEvent = await createdEvent(org, { personId: childId });
      const refused = async (response: Response, code: string): Promise<void> => {
        expect(await answer(response)).toEqual({ status: 422, text: `{"error":"${code}"}` });
      };

      await refused(
        await create(org, { householdId }, { photos: [fileId] }),
        "no_children_confirmation",
      );
      await refused(
        await update(org, eventId, 1, { photos: [fileId] }),
        "no_children_confirmation",
      );
      await refused(await create(org, { householdId }, withPhotos(newId())), "photo_unusable");
      await refused(await update(org, eventId, 1, withPhotos(fileId, fileId)), "photo_unusable");
      await refused(
        await create(org, { personId: childId }, withPhotos(fileId)),
        "photo_not_allowed",
      );
      await refused(await update(org, childEvent, 1, withPhotos(fileId)), "photo_not_allowed");

      const tooMany = Array.from({ length: 13 }, () => newId());
      expect((await create(org, { householdId }, withPhotos(...tooMany))).status).toBe(400);
    });

    it("tells a caller who is not a Community Admin nothing about a child's event", async () => {
      const org = await createOrg();
      const { childId } = await people(org);
      const fileId = await upload(org);
      const childEvent = await createdEvent(org, { personId: childId });
      const writer = await customCaller(org, ["people.manage", "people.restricted.read"]);
      const token = writer.accessToken;
      const bodies: Record<string, object> = {
        "a bad file id": withPhotos(newId()),
        "no confirmation": { photos: [fileId] },
        "a good request": withPhotos(fileId),
        "an empty list": { photos: [] },
        "no photos": {},
      };
      store.calls.length = 0;

      for (const [label, extra] of Object.entries(bodies)) {
        const child = await answer(await create(org, { personId: childId }, extra, token));
        const unknown = await answer(await create(org, { personId: newId() }, extra, token));
        expect(child, `create, ${label}`).toEqual(NOT_FOUND);
        expect(unknown, `create, ${label}`).toEqual(NOT_FOUND);
        const known = await answer(await update(org, childEvent, 1, extra, token));
        const missing = await answer(await update(org, newId(), 1, extra, token));
        expect(known, `update, ${label}`).toEqual(NOT_FOUND);
        expect(missing, `update, ${label}`).toEqual(NOT_FOUND);
      }
      // No file was looked at on the way.
      expect(store.calls).toEqual([]);
    });

    it("refuses a caller without both permissions before any file is touched", async () => {
      const org = await createOrg();
      const { householdId } = await people(org);
      const fileId = await upload(org);
      const eventId = await createdEvent(org, { householdId });
      store.calls.length = 0;
      for (const permission of ["people.manage", "people.restricted.read"]) {
        const { accessToken } = await customCaller(org, [permission]);
        const made = await create(org, { householdId }, withPhotos(fileId), accessToken);
        expect(await answer(made), permission).toEqual({ status: 403, text: "" });
        const changed = await update(org, eventId, 1, withPhotos(fileId), accessToken);
        expect(await answer(changed), permission).toEqual({ status: 403, text: "" });
      }
      expect(store.calls).toEqual([]);
      expect(await audits(org, "people.permission.denied")).toHaveLength(4);
    });

    it("refuses a file of another community", async () => {
      const org = await createOrg();
      const other = await createOrg();
      const { householdId } = await people(org);
      const foreign = await upload(other);
      const made = await create(org, { householdId }, withPhotos(foreign));
      expect(await answer(made)).toEqual({ status: 422, text: '{"error":"photo_unusable"}' });
    });

    it("is refused by the billing and suspension guard", async () => {
      const org = await createOrg();
      const { householdId } = await people(org);
      const fileId = await upload(org);
      const eventId = await createdEvent(org, { householdId }, withPhotos(fileId));
      const added = await upload(org);
      const begin = {
        communitySlug: org.slug,
        purpose: "life_event_photo",
        contentType: "image/jpeg",
        size: 100,
      };
      const writes = async (): Promise<number[]> => [
        (await create(org, { householdId }, withPhotos(added))).status,
        (await update(org, eventId, 1, { photos: [] })).status,
        (await post(UPLOADS, begin, org.owner.accessToken)).status,
        (await post(COMPLETE, { communitySlug: org.slug, uploadId: added }, org.owner.accessToken))
          .status,
      ];
      // A read is answered as the list is.
      const reads = async (): Promise<number[]> => [
        (await post(LIST, { communitySlug: org.slug, householdId }, org.owner.accessToken)).status,
        (await photosOf(org, eventId)).status,
      ];

      await platform`
        update platform.communities set suspended_at = now(), suspended_reason = 'other'
        where id = ${org.communityId}::uuid
      `;
      expect(await writes()).toEqual([423, 423, 423, 423]);
      expect(await reads()).toEqual([200, 200]);
      await platform`
        update platform.billing_accounts set stripe_status = 'canceled'
        where organisation_id = ${org.orgId}::uuid
      `;
      expect(await writes()).toEqual([402, 402, 402, 402]);
      expect(await reads()).toEqual([200, 200]);
    });

    it("without a file service refuses new photos and does everything else as before", async () => {
      const org = await createOrg();
      const { householdId } = await people(org);
      const fileId = await upload(org);
      const eventId = await createdEvent(org, { householdId }, withPhotos(fileId));
      const routes = lifeEventRoutes(deps(undefined));
      const call = async (pattern: string, body: object) => {
        const route = routes.find((item) => item.pattern === pattern)!;
        const response = await withRequest({ requestId: REQUEST_ID }, () =>
          Promise.resolve(
            route.handle(
              new Request(`http://127.0.0.1${pattern}`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-community-hub-hostname": API_HOSTNAME,
                  authorization: `Bearer ${org.owner.accessToken}`,
                },
                body: JSON.stringify({ communitySlug: org.slug, ...body }),
              }),
              { billing: route.billing, pattern: route.pattern },
            ),
          ),
        );
        return answer(response);
      };

      const refused = { status: 503, text: '{"error":"files_unavailable"}' };
      expect(await call(CREATE, { householdId, ...EVENT, ...withPhotos(newId()) })).toEqual(
        refused,
      );
      expect(await call(UPDATE, { eventId, version: 1, ...EVENT, ...withPhotos(newId()) })).toEqual(
        refused,
      );
      expect((await call(CREATE, { householdId, ...EVENT })).status).toBe(201);
      expect((await call(UPDATE, { eventId, version: 1, ...EVENT })).status).toBe(200);
      const list = await call(LIST, { householdId });
      expect(list.status).toBe(200);
      const items = listFamilyLifeEventsResponse.parse(JSON.parse(list.text)).items;
      expect(items.find((item) => item.eventId === eventId)).toMatchObject({
        photoCount: 1,
        firstPhotoUrl: null,
      });
      const photos = await call(PHOTOS, { eventId });
      expect(JSON.parse(photos.text)).toEqual({ photos: [{ fileId, url: null }] });
    });
  });

  describe("seeing", () => {
    it("lists a count and the first photo, and never stores the answer", async () => {
      const org = await createOrg();
      const { householdId, adultId, childId } = await people(org);
      const first = await upload(org);
      const second = await upload(org);
      const mine = await createdEvent(org, { personId: adultId }, withPhotos(first, second));
      const bare = await createdEvent(org, { householdId });
      const childEvent = await createdEvent(org, { personId: childId });
      const list = async (subject: object) => {
        const response = await post(
          LIST,
          { communitySlug: org.slug, ...subject },
          org.owner.accessToken,
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        return (await response.json()) as { items: Record<string, unknown>[] };
      };

      const adult = listLifeEventsResponse.parse(await list({ personId: adultId }));
      expect(adult.items).toEqual([
        expect.objectContaining({
          eventId: mine,
          photoCount: 2,
          firstPhotoUrl: "https://download.invalid/signed",
        }),
      ]);
      const family = listFamilyLifeEventsResponse.parse(await list({ householdId }));
      expect(family.items.find((item) => item.eventId === bare)).toMatchObject({
        photoCount: 0,
        firstPhotoUrl: null,
      });
      const child = await list({ personId: childId });
      expect(child.items).toEqual([{ eventId: childEvent, version: 1 }]);

      const hidden = await post(
        "/v1/people/life-events/delete",
        { communitySlug: org.slug, eventId: mine, version: 1 },
        org.owner.accessToken,
      );
      expect(hidden.status).toBe(204);
      const deleted = await list({ personId: adultId, deleted: true });
      expect(deleted.items[0]).toMatchObject({ eventId: mine, photoCount: 2 });
      expect(deleted.items[0]).not.toHaveProperty("firstPhotoUrl");
    });

    it("answers an event's photos in order, links them uncached and audits the read", async () => {
      const org = await createOrg();
      const { householdId } = await people(org);
      const first = await upload(org);
      const second = await upload(org);
      const eventId = await createdEvent(org, { householdId }, withPhotos(second, first));
      const reader = await customCaller(org, ["people.restricted.read"]);
      store.calls.length = 0;

      const response = await photosOf(org, eventId, reader.accessToken);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = listLifeEventPhotosResponse.parse(await response.json());
      expect(body.photos.map((photo) => photo.fileId)).toEqual([second, first]);
      expect(store.callsOf("presignGet").map((call) => call.args)).toEqual([
        expect.objectContaining({ cacheControl: "no-store" }),
        expect.objectContaining({ cacheControl: "no-store" }),
      ]);
      expect(await audits(org, "people.life_event.photos_viewed")).toEqual([
        { purpose: "people.life_event.photos_viewed", target_ids: [eventId] },
      ]);
    });

    it("answers 404 for a child's, hidden, unknown or foreign event, and audits nothing", async () => {
      const org = await createOrg();
      const other = await createOrg();
      const { householdId, childId } = await people(org);
      const childEvent = await createdEvent(org, { personId: childId });
      const hidden = await createdEvent(org, { householdId });
      await post(
        "/v1/people/life-events/delete",
        { communitySlug: org.slug, eventId: hidden, version: 1 },
        org.owner.accessToken,
      );
      const theirs = await people(other);
      const foreign = await createdEvent(other, { householdId: theirs.householdId });

      for (const eventId of [childEvent, hidden, newId(), foreign]) {
        expect(await answer(await photosOf(org, eventId)), eventId).toEqual(NOT_FOUND);
      }
      expect(await audits(org, "people.life_event.photos_viewed")).toEqual([]);
    });

    it("asks for a session, Family Records and people.restricted.read", async () => {
      const org = await createOrg();
      const { householdId } = await people(org);
      const eventId = await createdEvent(org, { householdId });
      const manager = await customCaller(org, ["people.manage", "people.view"]);

      const anonymous = await post(PHOTOS, { communitySlug: org.slug, eventId });
      expect(anonymous.status).toBe(401);
      const refused = await photosOf(org, eventId, manager.accessToken);
      expect(await answer(refused)).toEqual({ status: 403, text: "" });
      expect(await audits(org, "people.permission.denied")).toEqual([
        { purpose: "people.permission.denied", target_ids: [org.orgId, org.communityId] },
      ]);

      const without = await createOrg(["people.directory"]);
      expect((await photosOf(without, newId())).status).toBe(403);
    });

    it("still answers when the file store fails, and logs no id or title", async () => {
      const org = await createOrg();
      const { householdId } = await people(org);
      const fileId = await upload(org);
      const eventId = await createdEvent(org, { householdId }, withPhotos(fileId));
      logs.length = 0;
      store.failOn.add("presignGet");
      try {
        const list = await post(
          LIST,
          { communitySlug: org.slug, householdId },
          org.owner.accessToken,
        );
        expect(list.status).toBe(200);
        const items = listFamilyLifeEventsResponse.parse(await list.json()).items;
        expect(items[0]).toMatchObject({ photoCount: 1, firstPhotoUrl: null });
        const photos = await photosOf(org, eventId);
        expect(await photos.json()).toEqual({ photos: [{ fileId, url: null }] });
      } finally {
        store.failOn.delete("presignGet");
      }
      const written = JSON.stringify(logs);
      expect(written).toContain("life_event_photo_link_failed");
      for (const secret of [fileId, eventId, EVENT.title, "example.test", "download.invalid"]) {
        expect(written).not.toContain(secret);
      }
    });
  });

  describe("uploading", () => {
    const begin = (org: Org, purpose = "life_event_photo") => ({
      communitySlug: org.slug,
      purpose,
      contentType: "image/jpeg",
      size: 100,
    });

    // A pending row, made by the service itself, whatever the community's modules.
    async function pending(org: Org, purpose: "life_event_photo" | "event_picture") {
      const made = await filesFor(app).createUpload(
        scopeOf(org),
        {
          userId: org.owner.userId,
          permissions: ["people.manage", "people.restricted.read", "events.manage"],
        },
        { purpose, contentType: "image/jpeg", size: 100, sweep: false },
      );
      return made.uploadId;
    }

    async function both(org: Org, purpose: "life_event_photo" | "event_picture", token: string) {
      const uploadId = await pending(org, purpose);
      store.put(uploadKey(scopeOf(org), uploadId), jpeg(), "image/jpeg");
      return [
        (await post(UPLOADS, begin(org, purpose), token)).status,
        (await post(COMPLETE, { communitySlug: org.slug, uploadId }, token)).status,
      ];
    }

    it("needs Family Records and not Engagement, and other purposes the reverse", async () => {
      // Family Records on, Engagement off.
      const records = await createOrg();
      expect(await both(records, "life_event_photo", records.owner.accessToken)).toEqual([
        200, 200,
      ]);
      expect(await both(records, "event_picture", records.owner.accessToken)).toEqual([403, 403]);
      const engagement = await createOrg(["module.engagement"]);
      expect(await both(engagement, "life_event_photo", engagement.owner.accessToken)).toEqual([
        403, 403,
      ]);
    });

    it("needs both permissions, and audits a refusal as a people one", async () => {
      const org = await createOrg();
      for (const permission of ["people.manage", "people.restricted.read"]) {
        const { accessToken } = await customCaller(org, [permission]);
        expect(await both(org, "life_event_photo", accessToken), permission).toEqual([403, 403]);
      }
      expect(await audits(org, "people.permission.denied")).toHaveLength(4);
      expect(await audits(org, "engagement.permission.denied")).toEqual([]);
      const pair = await customCaller(org, ["people.manage", "people.restricted.read"]);
      expect(await both(org, "life_event_photo", pair.accessToken)).toEqual([200, 200]);
    });

    it("answers another community's upload id as one that is not there", async () => {
      const org = await createOrg();
      const other = await createOrg();
      const theirs = await pending(other, "life_event_photo");
      const done = async (uploadId: string) =>
        answer(await post(COMPLETE, { communitySlug: org.slug, uploadId }, org.owner.accessToken));
      // Without Engagement, an id that is not there is refused by that module, as before.
      expect(await done(theirs)).toEqual(await done(newId()));
      expect((await done(theirs)).status).toBe(403);
      const engaged = await createOrg(["module.engagement", "people.households"]);
      const answers = [];
      for (const uploadId of [theirs, newId()]) {
        answers.push(
          await answer(
            await post(
              COMPLETE,
              { communitySlug: engaged.slug, uploadId },
              engaged.owner.accessToken,
            ),
          ),
        );
      }
      expect(answers).toEqual([NOT_FOUND, NOT_FOUND]);
    });
  });
});
