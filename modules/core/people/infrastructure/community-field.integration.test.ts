import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";

import { blindCommunityField, openCommunityField, sealCommunityField } from "../public/index.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

type Scope = { orgId: string; communityId: string };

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
const REQUEST_ID = "44444444-4444-4444-8444-444444444444";
const LABEL = "groups.group_location";
const VALUE = "Quillonwick Terrace parish hall";

let platform: ReturnType<typeof createPlaintextPlatformSql>;
let app: ReturnType<typeof createPlaintextAppSql>;
let directSql: ReturnType<typeof createPlaintextDirectSql>;
const kms = createLocalKmsPort();
const scopes: Scope[] = [];

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

beforeAll(async () => {
  const runtime = loadRuntime();
  directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(directSql);
  platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  app = createPlaintextAppSql(roleUrl(runtime, "app"));
});

afterAll(async () => {
  for (const scope of scopes) {
    await directSql`delete from app.community_keys where org_id = ${scope.orgId}::uuid`.catch(
      () => {},
    );
    await directSql`delete from app.organisation_keys where org_id = ${scope.orgId}::uuid`.catch(
      () => {},
    );
    await directSql`delete from platform.communities where organisation_id = ${scope.orgId}::uuid`.catch(
      () => {},
    );
    await directSql`delete from platform.organisations where id = ${scope.orgId}::uuid`.catch(
      () => {},
    );
  }
  await Promise.all([
    platform?.end({ timeout: 1 }),
    app?.end({ timeout: 1 }),
    directSql?.end({ timeout: 1 }),
  ]);
});

async function newScope(existingOrgId?: string): Promise<Scope> {
  const orgId = existingOrgId ?? newId();
  const communityId = newId();
  await platform.begin(async (tx) => {
    if (existingOrgId === undefined) {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}, ${`community-field-org-${orgId}`}, 'au', 'implicit')
      `;
    }
    await tx`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}, ${orgId}, ${`community-field-comm-${communityId}`}, 'au')
    `;
  });
  const scope = { orgId, communityId };
  scopes.push(scope);
  return scope;
}

describe("sealCommunityField and openCommunityField", () => {
  it("seals a value as bytes that are not the plaintext and opens it again", async () => {
    const scope = await newScope();
    const rowId = newId();
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, async (tx) => {
        const bytes = await sealCommunityField(tx, kms, KEY_ARN, {
          label: LABEL,
          rowId,
          value: VALUE,
        });
        expect(bytes).not.toBeNull();
        expect(Buffer.from(bytes as Uint8Array).includes(Buffer.from(VALUE))).toBe(false);
        const opened = await openCommunityField(tx, kms, KEY_ARN, {
          label: LABEL,
          rowId,
          bytes,
        });
        expect(opened).toBe(VALUE);
      }),
    );
  });

  it("keeps null as null in both directions", async () => {
    const scope = await newScope();
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, async (tx) => {
        expect(
          await sealCommunityField(tx, kms, KEY_ARN, { label: LABEL, rowId: newId(), value: null }),
        ).toBeNull();
        expect(
          await openCommunityField(tx, kms, KEY_ARN, { label: LABEL, rowId: newId(), bytes: null }),
        ).toBeNull();
      }),
    );
  });

  it("binds the label, the row id and the community into the seal", async () => {
    const scope = await newScope();
    const rowId = newId();
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, async (tx) => {
        const bytes = await sealCommunityField(tx, kms, KEY_ARN, {
          label: LABEL,
          rowId,
          value: VALUE,
        });
        await expect(
          openCommunityField(tx, kms, KEY_ARN, { label: "people.person_address", rowId, bytes }),
        ).rejects.toThrow();
        await expect(
          openCommunityField(tx, kms, KEY_ARN, { label: LABEL, rowId: newId(), bytes }),
        ).rejects.toThrow();
      }),
    );
  });

  it("does not open in another community of the same organisation", async () => {
    const first = await newScope();
    const second = await newScope(first.orgId);
    const rowId = newId();
    const bytes = await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, first, (tx) =>
        sealCommunityField(tx, kms, KEY_ARN, { label: LABEL, rowId, value: VALUE }),
      ),
    );
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, second, async (tx) => {
        // The second community has its own key, so this fails on the key and the AAD, not on a
        // missing key.
        await sealCommunityField(tx, kms, KEY_ARN, { label: LABEL, rowId: newId(), value: "x" });
        await expect(
          openCommunityField(tx, kms, KEY_ARN, { label: LABEL, rowId, bytes }),
        ).rejects.toThrow();
      }),
    );
  });
});

describe("blindCommunityField", () => {
  it("gives one index for one value, a different one for another, and none that is the plaintext", async () => {
    const scope = await newScope();
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, async (tx) => {
        const input = { purpose: "giving.donor_email", value: "donor@example.test" };
        const first = await blindCommunityField(tx, kms, KEY_ARN, input);
        const again = await blindCommunityField(tx, kms, KEY_ARN, input);
        const other = await blindCommunityField(tx, kms, KEY_ARN, {
          ...input,
          value: "other@example.test",
        });
        const purpose = await blindCommunityField(tx, kms, KEY_ARN, {
          ...input,
          purpose: "people.email",
        });
        expect(first).toHaveLength(32);
        expect(Buffer.from(first).equals(Buffer.from(again))).toBe(true);
        expect(Buffer.from(first).equals(Buffer.from(other))).toBe(false);
        expect(Buffer.from(first).equals(Buffer.from(purpose))).toBe(false);
      }),
    );
  });

  it("gives a different index for the same value in another community", async () => {
    const first = await newScope();
    const second = await newScope(first.orgId);
    const input = { purpose: "giving.donor_email", value: "donor@example.test" };
    const one = await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, first, (tx) => blindCommunityField(tx, kms, KEY_ARN, input)),
    );
    const two = await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, second, (tx) => blindCommunityField(tx, kms, KEY_ARN, input)),
    );
    expect(Buffer.from(one).equals(Buffer.from(two))).toBe(false);
  });
});
