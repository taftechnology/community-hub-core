import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";

import { readRequesterFamilyIn } from "../public/index.js";

type Runtime = { productOnlyUrl: string; passwords: { app: string } };
type Scope = { orgId: string; communityId: string };

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);
const BLOB = Buffer.from("0123456789abcdef0123456789abcdef");

let direct: ReturnType<typeof createPlaintextDirectSql>;
let app: ReturnType<typeof createPlaintextAppSql>;

beforeAll(async () => {
  const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(direct);
  const password = encodeURIComponent(runtime.passwords.app);
  app = createPlaintextAppSql(`postgres://app:${password}@127.0.0.1:5432/hub_product_only`);
});

afterAll(async () => {
  await app.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

async function scope(): Promise<Scope> {
  const orgId = newId();
  const communityId = newId();
  const t = communityId.replaceAll("-", "").slice(-12);
  await direct`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${`rf-o-${t}`}, 'au', 'implicit')`;
  await direct`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`rf-c-${t}`}, 'au')`;
  return { orgId, communityId };
}

async function household(s: Scope): Promise<string> {
  const id = newId();
  await direct`insert into app.households (id, org_id, community_id) values (${id}, ${s.orgId}, ${s.communityId})`;
  return id;
}

async function adult(s: Scope, given: string, family: string, householdId: string | null) {
  const id = newId();
  await direct`
    insert into app.persons (id, org_id, community_id, household_id, version, is_minor, age_basis, given_name, family_name)
    values (${id}, ${s.orgId}, ${s.communityId}, ${householdId}, 1, false, 'declared_adult', ${given}, ${family})
  `;
  return id;
}

async function minor(s: Scope, householdId: string) {
  const id = newId();
  await direct`
    insert into app.persons (id, org_id, community_id, household_id, version, is_minor, age_basis, given_name_restricted, family_name_restricted)
    values (${id}, ${s.orgId}, ${s.communityId}, ${householdId}, 1, true, 'unknown', ${BLOB}, ${BLOB})
  `;
  return id;
}

async function hide(id: string): Promise<void> {
  await direct.begin(async (tx) => {
    await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
    await tx`update app.persons set deleted_at = now() - interval '1 hour', deleted_by = ${newId()} where id = ${id}`;
    await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
  });
}

const read = (s: Scope, personId: string) =>
  withRequest({ requestId: newId() }, () =>
    withAppTransaction(app, s, (tx) => readRequesterFamilyIn(tx, personId)),
  );

describe("readRequesterFamilyIn", () => {
  it("returns the requester's name, the other live adults' names and no minor flag for a family with no child", async () => {
    const s = await scope();
    const h = await household(s);
    const me = await adult(s, "Casey", "Synthetic", h);
    await adult(s, "Robin", "Synthetic", h);
    const gone = await adult(s, "Gone", "Adult", h);
    await hide(gone);
    expect(await read(s, me)).toEqual({
      requesterIsMinor: false,
      requesterName: "Casey Synthetic",
      otherAdultNames: ["Robin Synthetic"],
      householdHasMinor: false,
    });
  });

  it("counts a minor, hidden or not, and reads no minor's name", async () => {
    for (const hidden of [false, true]) {
      const s = await scope();
      const h = await household(s);
      const me = await adult(s, "Casey", "Synthetic", h);
      const child = await minor(s, h);
      if (hidden) {
        await hide(child);
      }
      const family = await read(s, me);
      expect(family?.householdHasMinor, String(hidden)).toBe(true);
      expect(family?.otherAdultNames).toEqual([]);
      expect(JSON.stringify(family)).not.toContain("0123456789abcdef");
    }
  });

  it("handles a requester with no household, a minor requester, a hidden requester and an unknown id", async () => {
    const s = await scope();
    const alone = await adult(s, "Casey", "Synthetic", null);
    expect(await read(s, alone)).toEqual({
      requesterIsMinor: false,
      requesterName: "Casey Synthetic",
      otherAdultNames: [],
      householdHasMinor: false,
    });
    const h = await household(s);
    const child = await minor(s, h);
    expect(await read(s, child)).toMatchObject({
      requesterIsMinor: true,
      requesterName: null,
      householdHasMinor: true,
    });
    const hiddenMe = await adult(s, "Hid", "Den", h);
    await hide(hiddenMe);
    expect(await read(s, hiddenMe)).toBeNull();
    expect(await read(s, newId())).toBeNull();
  });

  it("reads nothing across communities", async () => {
    const a = await scope();
    const b = await scope();
    const me = await adult(a, "Casey", "Synthetic", null);
    expect(await read(b, me)).toBeNull();
  });
});
