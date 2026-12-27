import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  applyProductMigrations,
  newId,
  withAppTransaction,
  type AppTransaction,
} from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";
import { isAuditAction, isAuditPurpose } from "@community-hub/kernel/module";

import {
  addLifeEventPhotos,
  createHousehold,
  createLifeEvent,
  createPerson,
  hideLifeEvent,
  linkLifeEventPhotos,
  listDeletedLifeEvents,
  listFamilyLifeEvents,
  listLifeEvents,
  PeopleError,
  prepareLifeEventPhotos,
  purgeRemovedLifeEventPhotos,
  readLifeEventPhotoFiles,
  restoreLifeEvent,
  updateLifeEvent,
  type LifeEventPhotoFiles,
  type LifeEventPhotos,
} from "../public/index.js";
import { databaseRefusal } from "./life-event-photos.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};
type Scope = { orgId: string; communityId: string };
type Target = { personId: string } | { householdId: string };

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);
const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");
const REQUEST_ID = "33333333-3333-4333-8333-333333333333";
const NOW = new Date("2026-11-01T00:00:00Z");
const STAFF = randomUUID();

const EVENT = { title: "Wedding", type: "marriage", date: "2020-06-20" } as const;

function roleUrl(runtime: Runtime, role: "app" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

let platform: ReturnType<typeof createPlaintextPlatformSql>;
let app: ReturnType<typeof createPlaintextAppSql>;
let direct: ReturnType<typeof createPlaintextDirectSql>;
const kms = createLocalKmsPort();

beforeAll(async () => {
  const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(direct);
  platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  app = createPlaintextAppSql(roleUrl(runtime, "app"));
});

afterAll(async () => {
  await app.end({ timeout: 1 });
  await platform.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

function inScope<T>(scope: Scope, run: (tx: AppTransaction) => Promise<T>): Promise<T> {
  return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, run));
}

// The files half, recorded. The real adapter is tested in apps/api.
function fakeFiles() {
  const port = {
    prepared: [] as string[],
    claimed: [] as string[],
    purged: [] as string[][],
    refused: new Set<string>(),
    linkFails: false,
    // Runs inside the save, at the claim: a test uses it to make the database refuse the row.
    onClaim: undefined as ((tx: AppTransaction, fileId: string) => Promise<void>) | undefined,
    async prepare(_scope: Scope, fileId: string) {
      port.prepared.push(fileId);
      if (port.refused.has(fileId)) {
        throw new PeopleError("photo_unusable");
      }
    },
    async claim(tx: AppTransaction, _scope: Scope, fileId: string) {
      port.claimed.push(fileId);
      if (port.refused.has(fileId)) {
        throw new PeopleError("photo_unusable");
      }
      await port.onClaim?.(tx, fileId);
    },
    async purge(_scope: Scope, fileIds: readonly string[]) {
      port.purged.push([...fileIds]);
    },
    async link(_scope: Scope, fileId: string) {
      if (port.linkFails) {
        throw new TypeError("https://files.invalid/secret-address");
      }
      return `https://files.invalid/${fileId}`;
    },
  } satisfies LifeEventPhotoFiles & Record<string, unknown>;
  return port;
}
type FakeFiles = ReturnType<typeof fakeFiles>;

async function community(): Promise<Scope> {
  const orgId = newId();
  const communityId = newId();
  await platform.begin(async (tx) => {
    await tx`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`lep-o-${orgId}`}, 'au', 'implicit')
    `;
    await tx`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}, ${orgId}, ${`lep-c-${communityId}`}, 'au')
    `;
  });
  return { orgId, communityId };
}

async function file(scope: Scope): Promise<string> {
  const id = randomUUID();
  await withAppTransaction(app, scope, async (tx) => {
    await tx`
      insert into app.files (org_id, community_id, id, purpose, content_type, size_bytes, status, object_key, created_by, created_at, updated_at)
      values (${scope.orgId}, ${scope.communityId}, ${id}, 'life_event_photo', 'image/jpeg', 5, 'checked', ${`k/${id}`}, ${STAFF}, ${NOW}, ${NOW})
    `;
  });
  return id;
}

async function files3(scope: Scope): Promise<[string, string, string]> {
  return [await file(scope), await file(scope), await file(scope)];
}

async function people(scope: Scope) {
  return inScope(scope, async (tx) => {
    const family = await createHousehold(tx, kms, KEY_ARN, {
      now: NOW,
      label: null,
      actorUserId: null,
    });
    const person = (givenName: string, declaredAdult: boolean) =>
      createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult,
        householdId: family.householdId,
        dateOfBirth: null,
        givenName,
        familyName: "Synthetic",
        email: null,
        phone: null,
        actorUserId: null,
      });
    const adult = await person("Ada", true);
    const child = await person("Kit", false);
    return {
      householdId: family.householdId,
      adultId: adult.personId,
      childId: child.personId,
    };
  });
}

function photosOf(
  files: FakeFiles,
  fileIds: string[],
  over: Partial<LifeEventPhotos> = {},
): LifeEventPhotos {
  return { files, fileIds, noChildrenConfirmed: true, childView: "admin", ...over };
}

// A save as the route does it: the check and the file copy first, then the write.
async function create(scope: Scope, target: Target, photos?: LifeEventPhotos) {
  if (photos !== undefined) {
    await prepareLifeEventPhotos(app, scope, { ...target, photos });
  }
  return inScope(scope, (tx) =>
    createLifeEvent(tx, kms, KEY_ARN, {
      ...EVENT,
      ...target,
      actorUserId: STAFF,
      now: NOW,
      photos,
    }),
  );
}

async function update(scope: Scope, eventId: string, version: number, photos?: LifeEventPhotos) {
  if (photos !== undefined) {
    await prepareLifeEventPhotos(app, scope, { eventId, photos });
  }
  return inScope(scope, (tx) =>
    updateLifeEvent(tx, kms, KEY_ARN, {
      ...EVENT,
      eventId,
      version,
      actorUserId: STAFF,
      now: NOW,
      photos,
    }),
  );
}

async function rows(scope: Scope, eventId: string) {
  return withAppTransaction(
    app,
    scope,
    (tx) => tx<{ id: string; file_id: string; position: number; by: string }[]>`
      select id::text as id, file_id::text as file_id, position,
        no_children_confirmed_by_user_id::text as by
      from app.life_event_photos where event_id = ${eventId} order by position, id
    `,
  );
}

const fileIds = async (scope: Scope, eventId: string) =>
  (await rows(scope, eventId)).map((row) => row.file_id);

async function confirmations(scope: Scope) {
  return withAppTransaction(
    app,
    scope,
    (tx) => tx<{ target_ids: string[] }[]>`
      select target_ids::text[] as target_ids from app.audit_events
      where action = 'people.life_event.photos_confirmed'
    `,
  );
}

async function eventCount(scope: Scope): Promise<number> {
  const found = await withAppTransaction(
    app,
    scope,
    (tx) => tx<{ n: number }[]>`select count(*)::int as n from app.life_events`,
  );
  return found[0]?.n ?? 0;
}

const coded = (code: string) => ({ name: "PeopleError", code });

describe("life event photos: saving", { timeout: 60_000 }, () => {
  it("names both audit actions", () => {
    for (const name of [
      "people.life_event.photos_confirmed",
      "people.life_event.photos_viewed",
    ] as const) {
      expect(isAuditAction(name)).toBe(true);
      expect(isAuditPurpose(name)).toBe(true);
    }
  });

  it("creates with photos in order and records who confirmed, with ids only", async () => {
    const scope = await community();
    const { adultId, householdId } = await people(scope);
    for (const target of [{ personId: adultId }, { householdId }]) {
      const files = fakeFiles();
      const [a, b] = await files3(scope);
      const made = await create(scope, target, photosOf(files, [b, a]));
      expect(await fileIds(scope, made.eventId)).toEqual([b, a]);
      expect((await rows(scope, made.eventId)).map((r) => [r.position, r.by])).toEqual([
        [0, STAFF],
        [1, STAFF],
      ]);
      expect([...files.claimed].sort()).toEqual([a, b].sort());
      expect([...files.prepared].sort()).toEqual([a, b].sort());
      expect((await confirmations(scope)).map((r) => r.target_ids)).toContainEqual([made.eventId]);
    }
  });

  it("reorders and removes without asking again, and keeps the rows of the photos that stay", async () => {
    const scope = await community();
    const { adultId } = await people(scope);
    const files = fakeFiles();
    const [a, b, c] = await files3(scope);
    const made = await create(scope, { personId: adultId }, photosOf(files, [a, b]));
    const first = await rows(scope, made.eventId);

    const added = await update(scope, made.eventId, 1, photosOf(files, [a, b, c]));
    expect(added).toEqual({ version: 2 });
    expect(await fileIds(scope, made.eventId)).toEqual([a, b, c]);
    files.claimed.length = 0;
    files.prepared.length = 0;

    const moved = await update(
      scope,
      made.eventId,
      2,
      photosOf(files, [c, a], {
        noChildrenConfirmed: undefined,
      }),
    );
    expect(moved).toEqual({ version: 3, removedFileIds: [b] });
    const after = await rows(scope, made.eventId);
    expect(after.map((r) => [r.file_id, r.position])).toEqual([
      [c, 0],
      [a, 1],
    ]);
    expect(after.find((r) => r.file_id === a)?.id).toBe(first[0]?.id);
    expect(files.claimed).toEqual([]);
    expect(files.prepared).toEqual([]);
    expect(await confirmations(scope)).toHaveLength(2);
  });

  it("leaves the photos alone when the key is left out, and an empty list removes them", async () => {
    const scope = await community();
    const { adultId } = await people(scope);
    const files = fakeFiles();
    const [a] = await files3(scope);
    const made = await create(scope, { personId: adultId }, photosOf(files, [a]));
    await update(scope, made.eventId, 1);
    expect(await fileIds(scope, made.eventId)).toEqual([a]);
    const emptied = await update(scope, made.eventId, 2, photosOf(files, []));
    expect(emptied).toEqual({ version: 3, removedFileIds: [a] });
    expect(await fileIds(scope, made.eventId)).toEqual([]);
  });

  it("refuses an unconfirmed new photo and writes nothing", async () => {
    const scope = await community();
    const { adultId } = await people(scope);
    const [a, b] = await files3(scope);
    const files = fakeFiles();
    await expect(
      create(
        scope,
        { personId: adultId },
        photosOf(files, [a], { noChildrenConfirmed: undefined }),
      ),
    ).rejects.toMatchObject(coded("no_children_confirmation"));
    expect(files.prepared).toEqual([]);
    expect(await eventCount(scope)).toBe(0);

    const made = await create(scope, { personId: adultId }, photosOf(files, [a]));
    await expect(
      update(scope, made.eventId, 1, photosOf(files, [a, b], { noChildrenConfirmed: undefined })),
    ).rejects.toMatchObject(coded("no_children_confirmation"));
    expect(await fileIds(scope, made.eventId)).toEqual([a]);
    // The write checks for itself, whatever ran before it.
    await expect(
      inScope(scope, (tx) =>
        createLifeEvent(tx, kms, KEY_ARN, {
          ...EVENT,
          personId: adultId,
          actorUserId: STAFF,
          now: NOW,
          photos: photosOf(files, [b], { noChildrenConfirmed: false }),
        }),
      ),
    ).rejects.toMatchObject(coded("no_children_confirmation"));
    expect(await eventCount(scope)).toBe(1);
  });

  it("refuses photos on a child's event before the box and the files, and takes an empty list", async () => {
    const scope = await community();
    const { childId } = await people(scope);
    const files = fakeFiles();
    const [a] = await files3(scope);
    const unconfirmed = photosOf(files, [a], { noChildrenConfirmed: undefined });
    await expect(create(scope, { personId: childId }, unconfirmed)).rejects.toMatchObject(
      coded("photo_not_allowed"),
    );

    const made = await create(scope, { personId: childId }, photosOf(files, []));
    await update(scope, made.eventId, 1, photosOf(files, []));
    await expect(update(scope, made.eventId, 2, photosOf(files, [a]))).rejects.toMatchObject(
      coded("photo_not_allowed"),
    );
    expect(files.prepared).toEqual([]);
    expect(files.claimed).toEqual([]);
    expect(await fileIds(scope, made.eventId)).toEqual([]);
    // The service's own test, not the database's.
    await expect(
      inScope(scope, (tx) =>
        updateLifeEvent(tx, kms, KEY_ARN, {
          ...EVENT,
          eventId: made.eventId,
          version: 2,
          actorUserId: STAFF,
          now: NOW,
          photos: photosOf(files, [a]),
        }),
      ),
    ).rejects.toMatchObject(coded("photo_not_allowed"));
    expect(files.claimed).toEqual([]);
  });

  it("answers a caller who isn't an admin the same for a child's event as for an unknown one", async () => {
    const scope = await community();
    const { childId } = await people(scope);
    const files = fakeFiles();
    const [a] = await files3(scope);
    const childEvent = await create(scope, { personId: childId });
    const photos = photosOf(files, [a], {
      childView: "presence",
      noChildrenConfirmed: undefined,
    });
    for (const target of [
      { personId: childId },
      { personId: randomUUID() },
      { householdId: randomUUID() },
      { eventId: childEvent.eventId },
      { eventId: randomUUID() },
    ]) {
      await expect(
        prepareLifeEventPhotos(app, scope, { ...target, photos }),
        JSON.stringify(target),
      ).rejects.toMatchObject(coded("life_event_not_found"));
    }
    await expect(create(scope, { personId: childId }, { ...photos })).rejects.toMatchObject(
      coded("life_event_not_found"),
    );
    expect(files.prepared).toEqual([]);
  });

  it("answers photo_unusable for a file the port refuses, one named twice, and one on another event", async () => {
    const scope = await community();
    const { adultId, householdId } = await people(scope);
    const files = fakeFiles();
    const [a, b] = await files3(scope);
    await create(scope, { householdId }, photosOf(files, [a]));
    files.refused.add(b);
    const twice = await file(scope);
    for (const ids of [[b], ["not-a-file"], [a], [twice, twice]]) {
      await expect(
        create(scope, { personId: adultId }, photosOf(files, ids)),
        ids.join(),
      ).rejects.toMatchObject(coded("photo_unusable"));
    }
    // Refused at the claim, after the check before the save passed.
    files.refused.clear();
    const [c] = await files3(scope);
    await prepareLifeEventPhotos(app, scope, { personId: adultId, photos: photosOf(files, [c]) });
    files.refused.add(c);
    await expect(
      inScope(scope, (tx) =>
        createLifeEvent(tx, kms, KEY_ARN, {
          ...EVENT,
          personId: adultId,
          actorUserId: STAFF,
          now: NOW,
          photos: photosOf(files, [c]),
        }),
      ),
    ).rejects.toMatchObject(coded("photo_unusable"));
    expect(await eventCount(scope)).toBe(1);
  });

  it("maps the database's own refusals to the same codes", async () => {
    const scope = await community();
    const { adultId, childId } = await people(scope);
    const [a, b] = await files3(scope);
    const files = fakeFiles();

    // 23503: no such file.
    await expect(
      create(scope, { personId: adultId }, photosOf(files, [randomUUID()])),
    ).rejects.toMatchObject(coded("photo_unusable"));

    // 23505: another save put the file on an event after this one looked.
    const other = await create(scope, { personId: adultId });
    files.onClaim = async (_tx, fileId) => {
      await withAppTransaction(app, scope, async (tx) => {
        await tx`
          insert into app.life_event_photos
            (org_id, community_id, id, event_id, position, file_id, no_children_confirmed_at, no_children_confirmed_by_user_id, created_at)
          values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${other.eventId}, 0, ${fileId},
            ${NOW}, ${STAFF}, ${NOW})
        `;
      });
    };
    await expect(create(scope, { personId: adultId }, photosOf(files, [a]))).rejects.toMatchObject(
      coded("photo_unusable"),
    );

    // 23514 from the trigger. The service reads the same row the trigger does, under a lock, so
    // it cannot be provoked through a save: the trigger's own refusal is mapped here.
    const childs = await create(scope, { personId: childId });
    const refused = await withAppTransaction(app, scope, async (tx) => {
      await tx`
        insert into app.life_event_photos
          (org_id, community_id, id, event_id, position, file_id, no_children_confirmed_at, no_children_confirmed_by_user_id, created_at)
        values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${childs.eventId}, 0, ${b},
          ${NOW}, ${STAFF}, ${NOW})
      `;
    }).catch((error: unknown) => error);
    expect(databaseRefusal(refused)).toMatchObject(coded("photo_not_allowed"));
    const unrelated = new TypeError("synthetic");
    expect(databaseRefusal(unrelated)).toBe(unrelated);
  });

  it("leaves a new file unclaimed when the version is old", async () => {
    const scope = await community();
    const { adultId } = await people(scope);
    const files = fakeFiles();
    const [a] = await files3(scope);
    const made = await create(scope, { personId: adultId });
    await update(scope, made.eventId, 1);
    await expect(update(scope, made.eventId, 1, photosOf(files, [a]))).rejects.toMatchObject(
      coded("conflict"),
    );
    expect(files.claimed).toEqual([]);
    expect(await fileIds(scope, made.eventId)).toEqual([]);
  });

  it("keeps one set when two saves run at once", async () => {
    const scope = await community();
    const { adultId } = await people(scope);
    const files = fakeFiles();
    const [a, b] = await files3(scope);
    const made = await create(scope, { personId: adultId });
    const results = await Promise.allSettled([
      update(scope, made.eventId, 1, photosOf(files, [a])),
      update(scope, made.eventId, 1, photosOf(files, [b])),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({
      reason: coded("conflict"),
    });
    const winner = results[0]?.status === "fulfilled" ? a : b;
    expect(await fileIds(scope, made.eventId)).toEqual([winner]);
  });
});

describe("life event photos: reading", { timeout: 60_000 }, () => {
  async function seeded() {
    const scope = await community();
    const ids = await people(scope);
    const files = fakeFiles();
    const [a, b, c] = await files3(scope);
    const adults = await create(scope, { personId: ids.adultId }, photosOf(files, [b, a]));
    const family = await create(scope, { householdId: ids.householdId }, photosOf(files, [c]));
    const bare = await create(scope, { householdId: ids.householdId });
    const childs = await create(scope, { personId: ids.childId });
    return { scope, ...ids, files, a, b, c, adults, family, bare, childs };
  }

  const links = (files: FakeFiles, logs: unknown[] = []) => ({
    files,
    log: (message: string, fields: { errorClass: string }) => {
      logs.push({ message, fields });
    },
  });

  it("gives an adult's and a family's events a count and the first photo's link", async () => {
    const s = await seeded();
    const family = await inScope(s.scope, (tx) =>
      listFamilyLifeEvents(tx, kms, KEY_ARN, {
        householdId: s.householdId,
        actorUserId: STAFF,
        childView: "admin",
      }),
    );
    const items = await addLifeEventPhotos(app, s.scope, family.items, links(s.files));
    const byId = new Map(items.map((i) => [i.eventId, [i.photoCount, i.firstPhotoUrl]]));
    expect(byId).toEqual(
      new Map([
        [s.adults.eventId, [2, `https://files.invalid/${s.b}`]],
        [s.family.eventId, [1, `https://files.invalid/${s.c}`]],
        [s.bare.eventId, [0, null]],
      ]),
    );
    expect(items.map((i) => i.title)).toEqual(family.items.map((i) => i.title));
  });

  it("leaves a child's item as it was", async () => {
    const s = await seeded();
    const own = await inScope(s.scope, (tx) =>
      listLifeEvents(tx, kms, KEY_ARN, {
        personId: s.childId,
        actorUserId: STAFF,
        childView: "admin",
      }),
    );
    expect(await addLifeEventPhotos(app, s.scope, own.items, links(s.files))).toStrictEqual([
      { eventId: s.childs.eventId, version: 1 },
    ]);
  });

  it("gives a hidden event a count and no link, and a restore brings the photos back", async () => {
    const s = await seeded();
    const hide = {
      eventId: s.adults.eventId,
      actorUserId: STAFF,
      childView: "admin" as const,
      now: NOW,
    };
    await inScope(s.scope, (tx) => hideLifeEvent(tx, { ...hide, version: 1 }));
    const deleted = await inScope(s.scope, (tx) =>
      listDeletedLifeEvents(tx, kms, KEY_ARN, {
        personId: s.adultId,
        actorUserId: STAFF,
        childView: "admin",
      }),
    );
    const items = await addLifeEventPhotos(app, s.scope, deleted.items, links(s.files));
    expect(items[0]?.photoCount).toBe(2);
    expect(items[0]).not.toHaveProperty("firstPhotoUrl");
    await expect(
      inScope(s.scope, (tx) => readLifeEventPhotoFiles(tx, { eventId: s.adults.eventId })),
    ).rejects.toMatchObject(coded("life_event_not_found"));

    await inScope(s.scope, (tx) => restoreLifeEvent(tx, { ...hide, version: 2 }));
    expect(
      await inScope(s.scope, (tx) => readLifeEventPhotoFiles(tx, { eventId: s.adults.eventId })),
    ).toEqual([s.b, s.a]);
  });

  it("opens an event's photos in order, and nothing for a child's or an unknown event", async () => {
    const s = await seeded();
    const ids = await inScope(s.scope, (tx) =>
      readLifeEventPhotoFiles(tx, { eventId: s.adults.eventId }),
    );
    expect(await linkLifeEventPhotos(s.files, s.scope, ids, () => undefined)).toEqual([
      `https://files.invalid/${s.b}`,
      `https://files.invalid/${s.a}`,
    ]);
    for (const eventId of [s.childs.eventId, randomUUID()]) {
      await expect(
        inScope(s.scope, (tx) => readLifeEventPhotoFiles(tx, { eventId })),
      ).rejects.toMatchObject(coded("life_event_not_found"));
    }
  });

  it("keeps the list when no link can be made, and logs the error's class once", async () => {
    const s = await seeded();
    const family = await inScope(s.scope, (tx) =>
      listFamilyLifeEvents(tx, kms, KEY_ARN, {
        householdId: s.householdId,
        actorUserId: STAFF,
        childView: "admin",
      }),
    );
    s.files.linkFails = true;
    const logs: unknown[] = [];
    const items = await addLifeEventPhotos(app, s.scope, family.items, links(s.files, logs));
    expect(items.map((i) => i.firstPhotoUrl)).toEqual([null, null, null]);
    expect(items.map((i) => i.photoCount).sort()).toEqual([0, 1, 2]);
    expect(logs).toEqual([
      { message: "life_event_photo_link_failed", fields: { errorClass: "TypeError" } },
    ]);
    const unstored = await addLifeEventPhotos(app, s.scope, family.items, {
      files: undefined,
      log: () => undefined,
    });
    expect(unstored.map((i) => i.firstPhotoUrl)).toEqual([null, null, null]);
    expect(unstored.map((i) => i.photoCount).sort()).toEqual([0, 1, 2]);
  });

  it("purges removed files after a save, and a failure is logged by class", async () => {
    const files = fakeFiles();
    const scope = await community();
    await purgeRemovedLifeEventPhotos(files, scope, ["f1"], () => undefined);
    await purgeRemovedLifeEventPhotos(files, scope, [], () => undefined);
    expect(files.purged).toEqual([["f1"]]);
    const logs: unknown[] = [];
    await purgeRemovedLifeEventPhotos(
      {
        ...files,
        purge: () => Promise.reject(new TypeError("synthetic")),
      },
      scope,
      ["f2"],
      (message, fields) => {
        logs.push({ message, fields });
      },
    );
    expect(logs).toEqual([
      { message: "life_event_photo_purge_failed", fields: { errorClass: "TypeError" } },
    ]);
  });
});
