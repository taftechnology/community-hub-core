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
import { createFilesService, fileKey, uploadKey } from "@community-hub/files";
import { FakeObjectStore, FakePublicFileCdn, jpeg } from "@community-hub/files/test-support";
import { withRequest } from "@community-hub/kernel";
import {
  createHousehold,
  createLifeEvent,
  linkLifeEventPhotos,
  prepareLifeEventPhotos,
  purgeRemovedLifeEventPhotos,
  readLifeEventPhotoFiles,
  updateLifeEvent,
  type LifeEventPhotos,
} from "@community-hub/people";

import { createLifeEventFilesPort } from "./life-event-files-port.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};
type Scope = { orgId: string; communityId: string };

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);
const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");
const REQUEST_ID = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2026-12-15T09:00:00Z");
const STAFF = randomUUID();
const PICTURE = jpeg();

let direct: ReturnType<typeof createPlaintextDirectSql>;
let app: ReturnType<typeof createPlaintextAppSql>;
let platform: ReturnType<typeof createPlaintextPlatformSql>;
const kms = createLocalKmsPort();
const store = new FakeObjectStore();
const service = () =>
  createFilesService({ sql: app, store, cdn: new FakePublicFileCdn(), now: () => NOW });

function roleUrl(runtime: Runtime, role: "app" | "platform"): string {
  return `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;
}

beforeAll(async () => {
  const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  app = createPlaintextAppSql(roleUrl(runtime, "app"));
  platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  await applyProductMigrations(direct);
});

afterAll(async () => {
  await app.end({ timeout: 1 });
  await platform.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

function inScope<T>(scope: Scope, run: (tx: AppTransaction) => Promise<T>): Promise<T> {
  return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, run));
}

async function community(): Promise<Scope & { householdId: string }> {
  const orgId = newId();
  const communityId = newId();
  await platform.begin(async (tx) => {
    await tx`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`lefp-o-${orgId}`}, 'au', 'implicit')
    `;
    await tx`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}, ${orgId}, ${`lefp-c-${communityId}`}, 'au')
    `;
  });
  const family = await inScope({ orgId, communityId }, (tx) =>
    createHousehold(tx, kms, KEY_ARN, { now: NOW, label: null, actorUserId: null }),
  );
  return { orgId, communityId, householdId: family.householdId };
}

// A file as the upload routes leave it: the object under uploads/, the row checked or pending.
async function uploaded(
  scope: Scope,
  options: { purpose?: string; finished?: boolean } = {},
): Promise<string> {
  const purpose = options.purpose ?? "life_event_photo";
  const files = service();
  const created = await files.createUpload(
    scope,
    { userId: STAFF, permissions: ["people.manage", "people.restricted.read", "events.manage"] },
    { purpose, contentType: "image/jpeg", size: PICTURE.length },
  );
  store.put(uploadKey(scope, created.uploadId), PICTURE, "image/jpeg");
  if (options.finished !== false) {
    await files.completeUpload(
      scope,
      { userId: STAFF, permissions: ["people.manage", "people.restricted.read", "events.manage"] },
      created.uploadId,
    );
  }
  return created.uploadId;
}

function photos(fileIds: string[]): LifeEventPhotos {
  return {
    files: createLifeEventFilesPort(service()),
    fileIds,
    noChildrenConfirmed: true,
    childView: "admin",
  };
}

const EVENT = { title: "Wedding", type: "marriage", date: "2020-06-20" } as const;

async function create(scope: Scope & { householdId: string }, fileIds: string[]) {
  const wanted = photos(fileIds);
  await prepareLifeEventPhotos(app, scope, {
    householdId: scope.householdId,
    photos: wanted,
  });
  return inScope(scope, (tx) =>
    createLifeEvent(tx, kms, KEY_ARN, {
      ...EVENT,
      householdId: scope.householdId,
      actorUserId: STAFF,
      now: NOW,
      photos: wanted,
    }),
  );
}

async function statusOf(scope: Scope, fileId: string): Promise<string | undefined> {
  const rows = await withAppTransaction(
    app,
    scope,
    (tx) => tx<{ status: string }[]>`select status from app.files where id = ${fileId}`,
  );
  return rows[0]?.status;
}

const unusable = { name: "PeopleError", code: "photo_unusable" };

describe("life event photos over the file store", { timeout: 60_000 }, () => {
  it("attaches, links with no-store, and removes the object of a photo taken off", async () => {
    const scope = await community();
    const a = await uploaded(scope);
    const b = await uploaded(scope);
    const made = await create(scope, [a, b]);
    expect([await statusOf(scope, a), await statusOf(scope, b)]).toEqual(["ready", "ready"]);
    expect(store.objects.has(fileKey(scope, a))).toBe(true);

    store.calls.length = 0;
    const ids = await inScope(scope, (tx) =>
      readLifeEventPhotoFiles(tx, { eventId: made.eventId }),
    );
    const port = createLifeEventFilesPort(service());
    const links = await linkLifeEventPhotos(port, scope, ids, () => undefined);
    expect(links).toEqual([expect.any(String), expect.any(String)]);
    expect(store.callsOf("presignGet").map((call) => call.args)).toEqual(
      [a, b].map((id) => ({
        key: fileKey(scope, id),
        expiresSeconds: 300,
        filename: "photo.jpg",
        contentType: "image/jpeg",
        disposition: "inline",
        cacheControl: "no-store",
      })),
    );

    const saved = await inScope(scope, (tx) =>
      updateLifeEvent(tx, kms, KEY_ARN, {
        ...EVENT,
        eventId: made.eventId,
        version: 1,
        actorUserId: STAFF,
        now: NOW,
        photos: photos([b]),
      }),
    );
    expect(saved.removedFileIds).toEqual([a]);
    expect(await statusOf(scope, a)).toBe("discarded");
    await purgeRemovedLifeEventPhotos(port, scope, saved.removedFileIds ?? [], () => undefined);
    expect(await statusOf(scope, a)).toBeUndefined();
    expect(store.objects.has(fileKey(scope, a))).toBe(false);
    expect(store.objects.has(uploadKey(scope, a))).toBe(false);
    expect(store.objects.has(fileKey(scope, b))).toBe(true);
  });

  it("refuses another community's file, another purpose's, one not finished and one gone", async () => {
    const scope = await community();
    const other = await community();
    const theirs = await uploaded(other);
    const picture = await uploaded(scope, { purpose: "event_picture" });
    const unfinished = await uploaded(scope, { finished: false });
    const port = createLifeEventFilesPort(service());
    for (const fileId of [theirs, picture, unfinished, randomUUID()]) {
      await expect(create(scope, [fileId])).rejects.toMatchObject(unusable);
      // The write refuses it too, whatever ran before.
      await expect(
        inScope(scope, (tx) =>
          createLifeEvent(tx, kms, KEY_ARN, {
            ...EVENT,
            householdId: scope.householdId,
            actorUserId: STAFF,
            now: NOW,
            photos: photos([fileId]),
          }),
        ),
      ).rejects.toMatchObject(unusable);
      await expect(port.prepare(scope, fileId)).rejects.toMatchObject(unusable);
    }
    expect(await statusOf(other, theirs)).toBe("checked");
    expect(await statusOf(scope, picture)).toBe("checked");
  });

  it("does not call a file store's failure an unusable file", async () => {
    const scope = await community();
    const a = await uploaded(scope);
    store.failOn.add("copy");
    try {
      const failed = await create(scope, [a]).catch((error: unknown) => error);
      expect(failed).not.toMatchObject(unusable);
      expect(failed).toBeInstanceOf(Error);
    } finally {
      store.failOn.delete("copy");
    }
    expect(await statusOf(scope, a)).toBe("checked");
  });
});
