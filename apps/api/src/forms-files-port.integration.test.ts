import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { createFilesService, fileKey, uploadKey } from "@community-hub/files";
import {
  CapturingLogger,
  FakeObjectStore,
  FakePublicFileCdn,
} from "@community-hub/files/test-support";
import { createFormFiles, createFormsRepository } from "@community-hub/forms";

import { createFormFilesPort } from "./forms-files-port.js";

const NOW = new Date("2026-12-15T09:00:00Z");
const HOUR = 60 * 60 * 1000;
const ACTOR = randomUUID();
const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};
type Scope = { orgId: string; communityId: string };
type Direct = ReturnType<typeof createPlaintextDirectSql>;
type App = ReturnType<typeof createPlaintextAppSql>;
type Platform = ReturnType<typeof createPlaintextPlatformSql>;

const clock = { now: () => NOW };
let direct: Direct;
let app: App;
let platform: Platform;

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

/** A new organisation and community, as the platform rows the tenant tables expect. */
async function newScope(): Promise<Scope> {
  const orgId = newId();
  const communityId = newId();
  const tag = orgId.slice(-12);
  await direct`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${`fport-o-${tag}`}, 'au', 'implicit')`;
  await direct`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`fport-c-${tag}`}, 'au')`;
  return { orgId, communityId };
}

function service(store: FakeObjectStore) {
  return createFilesService({
    sql: app,
    store,
    cdn: new FakePublicFileCdn(),
    logger: new CapturingLogger(),
    now: () => NOW,
  });
}

/** A published form in the scope, so a link row has the form and version it names. */
async function publishedIn(scope: Scope): Promise<{ formId: string; versionId: string }> {
  const forms = createFormsRepository({ sql: app, clock });
  const created = await forms.createForm(scope, {
    actorUserId: ACTOR,
    title: "Contact",
    definition: {
      fields: [{ key: newId(), type: "text", label: "Subject" }],
      confirmationMessage: "Thank you.",
    },
    settings: { saveContacts: false, confirmationFieldKey: null },
  });
  const published = await forms.publish(scope, {
    formId: created.id,
    expectedRowVersion: created.rowVersion,
  });
  return { formId: published.id, versionId: published.published?.id ?? "" };
}

async function seedFile(scope: Scope, status: string): Promise<string> {
  const fileId = randomUUID();
  await withAppTransaction(app, scope, async (tx) => {
    await tx`
      insert into app.files (org_id, community_id, id, purpose, content_type, size_bytes, status, object_key, created_by, created_at, updated_at)
      values (${scope.orgId}, ${scope.communityId}, ${fileId}, 'form_attachment', 'application/pdf', 10, ${status}, ${`k-${fileId}`}, null, ${NOW}, ${NOW})
    `;
  });
  return fileId;
}

async function seedLink(
  scope: Scope,
  form: { formId: string; versionId: string },
  fileId: string,
  claimedAt: Date | null,
  expiresAt: Date,
): Promise<void> {
  await withAppTransaction(app, scope, async (tx) => {
    await tx`
      insert into app.form_submission_files
        (org_id, community_id, id, form_id, version_id, field_key, file_id, submission_id, created_at, expires_at, claimed_at)
      values
        (${scope.orgId}, ${scope.communityId}, ${randomUUID()}, ${form.formId}, ${form.versionId}, ${randomUUID()},
         ${fileId}, null, ${NOW}, ${expiresAt}, ${claimedAt})
    `;
  });
}

async function fileRowIds(scope: Scope): Promise<string[]> {
  const rows = await withAppTransaction(
    app,
    scope,
    (tx) => tx<{ id: string }[]>`select id from app.files where org_id = ${scope.orgId}::uuid`,
  );
  return rows.map((row) => row.id);
}

/** The committed status of a file, read on its own connection, so an open transaction's change is not seen. */
async function committedStatus(scope: Scope, fileId: string): Promise<string | undefined> {
  const rows = await withAppTransaction(
    app,
    scope,
    (tx) => tx<{ status: string }[]>`select status from app.files where id = ${fileId}::uuid`,
  );
  return rows[0]?.status;
}

describe("forms files port: the real files service, the fake object store", () => {
  it("FU-74 released rows and expired unclaimed tokens are removed with their objects, after the release commits", async () => {
    const scope = await newScope();
    const form = await publishedIn(scope);
    const store = new FakeObjectStore();
    const files = service(store);
    const released = await seedFile(scope, "ready");
    const expired = await seedFile(scope, "checked");
    const live = await seedFile(scope, "pending");
    await seedLink(
      scope,
      form,
      released,
      new Date(NOW.getTime() - HOUR / 2),
      new Date(NOW.getTime() + HOUR),
    );
    await seedLink(scope, form, expired, null, new Date(NOW.getTime() - HOUR));
    await seedLink(scope, form, live, null, new Date(NOW.getTime() + HOUR));
    store.put(uploadKey(scope, released), new Uint8Array(4));
    store.put(fileKey(scope, released), new Uint8Array(4));
    store.put(uploadKey(scope, expired), new Uint8Array(4));
    store.put(fileKey(scope, expired), new Uint8Array(4));
    store.put(uploadKey(scope, live), new Uint8Array(4));

    // Each delete records the status the database commits for its file at that moment.
    const seen: Array<string | undefined> = [];
    const realDelete = store.delete.bind(store);
    store.delete = async (key: string) => {
      seen.push(await committedStatus(scope, key.split("/").at(-1) ?? ""));
      return realDelete(key);
    };

    const count = await createFormFiles({
      sql: app,
      port: createFormFilesPort(files),
      clock,
    }).releaseFiles(scope, { limit: 50 });

    expect(count).toBe(2);
    expect(seen).toHaveLength(4);
    expect(seen.every((status) => status === "discarded")).toBe(true);
    expect(store.objects.has(uploadKey(scope, released))).toBe(false);
    expect(store.objects.has(fileKey(scope, released))).toBe(false);
    expect(store.objects.has(uploadKey(scope, expired))).toBe(false);
    expect(store.objects.has(fileKey(scope, expired))).toBe(false);
    expect(store.objects.has(uploadKey(scope, live))).toBe(true);
    expect(await fileRowIds(scope)).toEqual([live]);
  });

  it("FU-74 a claimed file is never swept, however old it is", async () => {
    const scope = await newScope();
    const store = new FakeObjectStore();
    const files = service(store);
    const claimed = await seedFile(scope, "ready");
    store.put(fileKey(scope, claimed), new Uint8Array(4));

    const removed = await createFormFilesPort(files).sweepStale(scope, {
      limit: 50,
      now: new Date(NOW.getTime() + 72 * HOUR),
    });

    expect(removed).toBe(0);
    expect(store.objects.has(fileKey(scope, claimed))).toBe(true);
    expect(await fileRowIds(scope)).toEqual([claimed]);
  });

  it("FU-74 an unused upload is swept at 24 hours and not before", async () => {
    const scope = await newScope();
    const store = new FakeObjectStore();
    const port = createFormFilesPort(service(store));
    const unused = await seedFile(scope, "checked");
    store.put(uploadKey(scope, unused), new Uint8Array(4));
    store.put(fileKey(scope, unused), new Uint8Array(4));

    const before = await port.sweepStale(scope, {
      limit: 50,
      now: new Date(NOW.getTime() + 24 * HOUR - 60_000),
    });
    expect(before).toBe(0);
    expect(store.objects.has(fileKey(scope, unused))).toBe(true);

    const after = await port.sweepStale(scope, {
      limit: 50,
      now: new Date(NOW.getTime() + 24 * HOUR + 60_000),
    });
    expect(after).toBe(1);
    expect(store.objects.has(uploadKey(scope, unused))).toBe(false);
    expect(store.objects.has(fileKey(scope, unused))).toBe(false);
    expect(await fileRowIds(scope)).toEqual([]);
  });
});

describe("forms files port: discard of a file whose row is already gone", () => {
  it("FU-20 discarding an id with no files row does nothing and throws nothing, so a delete is not failed by it", async () => {
    const scope = await newScope();
    const port = createFormFilesPort(service(new FakeObjectStore()));
    await expect(
      withAppTransaction(app, scope, (tx) => port.discard(tx, scope, randomUUID())),
    ).resolves.toBeUndefined();
  });
});
