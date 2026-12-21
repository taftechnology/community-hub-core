import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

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

import {
  addFamilyMemberIn,
  createHousehold,
  createPerson,
  hideHousehold,
  hidePerson,
  lockCallerFamilyIn,
  moveAdult,
  updateMinor,
  type AddFamilyMemberInput,
} from "../public/index.js";
import { householdFieldKeys, openField as openHouseholdField } from "./household.js";
import { communityFieldKeys } from "./person-keys.js";
import { openField } from "./person.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const REQUEST_ID = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2026-12-21T10:00:00+11:00");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

beforeAll(async () => {
  const runtime = loadRuntime();
  const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

type Kms = ReturnType<typeof createLocalKmsPort>;
type Scope = { orgId: string; communityId: string };
type AppSql = ReturnType<typeof createPlaintextAppSql>;

// One tenant, any number of transactions in it (two at once for the lock tests).
async function withTenantScope(
  slug: string,
  run: (ctx: {
    kms: Kms;
    scope: Scope;
    inTx: <T>(fn: (tx: AppTransaction) => Promise<T>) => Promise<T>;
  }) => Promise<void>,
): Promise<void> {
  const runtime = loadRuntime();
  const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const app: AppSql = createPlaintextAppSql(roleUrl(runtime, "app"));
  const organisationId = newId();
  const communityId = newId();
  const kms = createLocalKmsPort();
  const tenantSlug = `${slug.slice(0, 20)}-${organisationId.slice(-8)}`;
  try {
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${organisationId}, ${tenantSlug}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}, ${organisationId}, ${tenantSlug}, 'au')
      `;
    });
    const scope = { orgId: organisationId, communityId };
    await run({
      kms,
      scope,
      inTx: (fn) =>
        withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, fn)),
    });
  } finally {
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  }
}

async function withTenant(
  slug: string,
  run: (tx: AppTransaction, kms: Kms) => Promise<void>,
): Promise<void> {
  await withTenantScope(slug, ({ kms, inTx }) => inTx((tx) => run(tx, kms)));
}

async function makeCaller(
  tx: AppTransaction,
  kms: Kms,
  options: { family: boolean; familyName?: string } = { family: false },
): Promise<{ callerId: string; accountId: string; householdId: string | null }> {
  const familyName = options.familyName ?? "Quillfeather";
  let householdId: string | null = null;
  if (options.family) {
    householdId = (
      await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: `${familyName} Family`,
        actorUserId: null,
      })
    ).householdId;
  }
  const caller = await createPerson(tx, kms, KEY_ARN, {
    now: NOW,
    declaredAdult: true,
    householdId,
    dateOfBirth: null,
    givenName: "Mary",
    familyName,
    email: `caller.${newId().slice(-12)}@example.test`,
    phone: null,
    actorUserId: null,
    source: "mobile_app",
  });
  return { callerId: caller.personId, accountId: newId(), householdId };
}

function add(
  tx: AppTransaction,
  kms: Kms,
  who: { callerId: string; accountId: string },
  fields: Partial<AddFamilyMemberInput> & { relationship: string },
) {
  return addFamilyMemberIn(tx, kms, KEY_ARN, {
    now: NOW,
    actorUserId: who.accountId,
    callerPersonId: who.callerId,
    givenName: "Pip",
    familyName: "Quillfeather",
    ...fields,
  });
}

type PersonRow = {
  id: string;
  household_id: string | null;
  is_minor: boolean;
  age_basis: string;
  birthday_md: number | null;
  given_name: string | null;
  family_name: string | null;
  given_name_restricted: Uint8Array | null;
  date_of_birth: Uint8Array | null;
  email: Uint8Array | null;
  email_bidx: Uint8Array | null;
  phone: Uint8Array | null;
  phone_bidx: Uint8Array | null;
  gender: Uint8Array | null;
  address: Uint8Array | null;
  birth_year: Uint8Array | null;
  relationship: Uint8Array | null;
  added_by_person_id: string | null;
  source: string;
  version: number;
};

async function row(tx: AppTransaction, personId: string): Promise<PersonRow> {
  const rows = await tx<PersonRow[]>`
    select id::text as id, household_id::text as household_id, is_minor, age_basis, birthday_md,
      given_name, family_name, given_name_restricted, date_of_birth, email, email_bidx, phone,
      phone_bidx, gender, address, birth_year, relationship,
      added_by_person_id::text as added_by_person_id, source, version
    from app.persons where id = ${personId}::uuid
  `;
  const found = rows[0];
  if (found === undefined) {
    throw new Error("no such person");
  }
  return found;
}

async function communityId(tx: AppTransaction): Promise<string> {
  return (await tx<{ id: string }[]>`select current_setting('app.community_id') as id`)[0]!.id;
}

async function everythingWritten(tx: AppTransaction): Promise<string> {
  const audit = await tx`select * from app.audit_events`;
  const activity = await tx`select * from app.person_activity`;
  return JSON.stringify([audit, activity]);
}

describe("add a family member: child or adult", () => {
  it("holds a child known by year under the family's key, with the guardian link's rights", async () => {
    await withTenant("fam-child-year", async (tx, kms) => {
      const who = await makeCaller(tx, kms);
      const result = await add(tx, kms, who, {
        relationship: "Son",
        givenName: "Pip",
        familyName: "Quillfeather",
        birthYear: 2015,
        gender: "male",
      });
      expect(result).toEqual({
        personId: result.personId,
        givenName: "Pip",
        familyName: "Quillfeather",
        relationship: "Son",
        isChild: true,
      });

      const child = await row(tx, result.personId);
      expect(child.is_minor).toBe(true);
      expect(child.age_basis).toBe("birth_year");
      expect(child.source).toBe("mobile_app_family");
      expect(child.added_by_person_id).toBe(who.callerId);
      // No clear name, no date, no birthday number.
      expect(child.given_name).toBeNull();
      expect(child.family_name).toBeNull();
      expect(child.date_of_birth).toBeNull();
      expect(child.birthday_md).toBeNull();
      // The caller had no family: one was made, and both are in it.
      expect(child.household_id).not.toBeNull();
      const caller = await row(tx, who.callerId);
      expect(caller.household_id).toBe(child.household_id);

      // The year, the relationship and the gender open with the household key.
      const community = await communityId(tx);
      const keys = await householdFieldKeys(tx, kms, KEY_ARN, child.household_id!);
      expect(
        await openHouseholdField(
          child.birth_year,
          keys.enc,
          child.id,
          community,
          "people.birth_year",
        ),
      ).toBe("2015");
      expect(
        await openHouseholdField(
          child.relationship,
          keys.enc,
          child.id,
          community,
          "people.relationship",
        ),
      ).toBe("Son");
      expect(
        await openHouseholdField(
          child.gender,
          keys.enc,
          child.id,
          community,
          "people.person_gender",
        ),
      ).toBe("male");
      expect(
        await openHouseholdField(
          child.given_name_restricted,
          keys.enc,
          child.id,
          community,
          "people.given_name",
        ),
      ).toBe("Pip");

      // The guardian link: the caller, with consent, view and manage, and not pickup.
      const links = await tx<
        {
          guardian_person_id: string;
          consent: boolean;
          pickup: boolean;
          view: boolean;
          manage: boolean;
        }[]
      >`
        select guardian_person_id::text as guardian_person_id, consent, pickup, view, manage
        from app.guardian_links where child_person_id = ${child.id}::uuid
      `;
      expect(links).toEqual([
        {
          guardian_person_id: who.callerId,
          consent: true,
          pickup: false,
          view: true,
          manage: true,
        },
      ]);

      // The family is named from the caller's family name.
      const label = await tx<{ label: Uint8Array | null }[]>`
        select label from app.households where id = ${child.household_id}::uuid
      `;
      expect(
        await openHouseholdField(
          label[0]!.label,
          keys.enc,
          child.household_id!,
          community,
          "people.household_label",
        ),
      ).toBe("Quillfeather Family");
    });
  });

  it("holds a child known by a full date with the date sealed and no year", async () => {
    await withTenant("fam-child-date", async (tx, kms) => {
      const who = await makeCaller(tx, kms, { family: true });
      const result = await add(tx, kms, who, {
        relationship: "Daughter",
        givenName: "Wren",
        dateOfBirth: "2016-03-04",
      });
      const child = await row(tx, result.personId);
      expect(child.is_minor).toBe(true);
      expect(child.age_basis).toBe("date_of_birth");
      expect(child.birth_year).toBeNull();
      expect(child.birthday_md).toBe(304);
      expect(child.household_id).toBe(who.householdId);
      const keys = await householdFieldKeys(tx, kms, KEY_ARN, who.householdId!);
      expect(
        await openHouseholdField(
          child.date_of_birth,
          keys.enc,
          child.id,
          await communityId(tx),
          "people.date_of_birth",
        ),
      ).toBe("2016-03-04");
    });
  });

  it("holds an adult in the clear name columns under the community key, with every field sent", async () => {
    await withTenant("fam-adult", async (tx, kms) => {
      const who = await makeCaller(tx, kms, { family: true });
      const result = await add(tx, kms, who, {
        relationship: "Spouse",
        givenName: "Tom",
        email: "Tom.Quill@Example.test",
        phone: "+61 400 111 222",
        gender: "female",
        address: "1 Sample Lane",
        dateOfBirth: "1980-02-03",
      });
      expect(result.isChild).toBe(false);
      const adult = await row(tx, result.personId);
      expect(adult.is_minor).toBe(false);
      expect(adult.age_basis).toBe("date_of_birth");
      expect(adult.given_name).toBe("Tom");
      expect(adult.family_name).toBe("Quillfeather");
      expect(adult.source).toBe("mobile_app_family");
      expect(adult.added_by_person_id).toBe(who.callerId);
      expect(adult.household_id).toBe(who.householdId);
      expect(adult.birth_year).toBeNull();
      const community = await communityId(tx);
      const keys = await communityFieldKeys(tx, kms, KEY_ARN);
      expect(
        await openField(adult.relationship, keys.enc, adult.id, community, "people.relationship"),
      ).toBe("Spouse");
      expect(await openField(adult.email, keys.enc, adult.id, community, "people.email")).toBe(
        "tom.quill@example.test",
      );
      expect(await openField(adult.phone, keys.enc, adult.id, community, "people.phone")).toBe(
        "61400111222",
      );
      expect(
        await openField(adult.address, keys.enc, adult.id, community, "people.person_address"),
      ).toBe("1 Sample Lane");
    });
  });

  it("adds an adult by is_child false, or by a relationship that says adult, with nothing else", async () => {
    await withTenant("fam-adult-declared", async (tx, kms) => {
      const who = await makeCaller(tx, kms, { family: true });
      const byRelationship = await add(tx, kms, who, { relationship: "Parent" });
      const bySwitch = await add(tx, kms, who, { relationship: "Sibling", isChild: false });
      for (const id of [byRelationship.personId, bySwitch.personId]) {
        const adult = await row(tx, id);
        expect(adult.is_minor).toBe(false);
        expect(adult.age_basis).toBe("declared_adult");
      }
    });
  });

  it("refuses with a code, and writes nothing, when the child or adult cannot be told", async () => {
    await withTenant("fam-refuse", async (tx, kms) => {
      const who = await makeCaller(tx, kms);
      const cases: {
        fields: Partial<AddFamilyMemberInput> & { relationship: string };
        code: string;
      }[] = [
        { fields: { relationship: "Son" }, code: "year_needed" },
        { fields: { relationship: "Other" }, code: "year_needed" },
        { fields: { relationship: "Spouse", isChild: true }, code: "year_needed" },
        {
          fields: { relationship: "Spouse", isChild: true, dateOfBirth: "1980-01-01" },
          code: "child_date_conflict",
        },
        { fields: { relationship: "Son", birthYear: 2007 }, code: "birth_year_not_a_child" },
        { fields: { relationship: "Son", birthYear: 2027 }, code: "birth_year_in_future" },
        { fields: { relationship: "Son", dateOfBirth: "2027-01-01" }, code: "date_in_future" },
        { fields: { relationship: "Cousin" }, code: "invalid_relationship" },
        { fields: { relationship: "Spouse", gender: "unknown" }, code: "invalid_gender" },
        { fields: { relationship: "Spouse", email: "not-an-email" }, code: "invalid_email" },
        { fields: { relationship: "Spouse", phone: "12" }, code: "invalid_phone" },
      ];
      for (const { fields, code } of cases) {
        await expect(add(tx, kms, who, fields)).rejects.toMatchObject({
          name: "PeopleError",
          code,
        });
      }
      // Nothing was made: the caller has no family and added nobody.
      expect((await row(tx, who.callerId)).household_id).toBeNull();
      const added = await tx<{ count: number }[]>`
        select count(*)::int as count from app.persons where added_by_person_id is not null
      `;
      expect(added[0]!.count).toBe(0);
    });
  });

  it("refuses a gender or an address for a child from every other caller of createPerson", async () => {
    await withTenant("fam-create-person-guard", async (tx, kms) => {
      const home = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: "Home",
        actorUserId: null,
      });
      const base = {
        now: NOW,
        declaredAdult: false,
        householdId: home.householdId,
        dateOfBirth: "2016-03-04",
        givenName: "Kid",
        familyName: "Sample",
        email: null,
        phone: null,
        actorUserId: null,
      };
      await expect(
        createPerson(tx, kms, KEY_ARN, { ...base, gender: "male" }),
      ).rejects.toMatchObject({
        code: "invalid_input",
      });
      await expect(
        createPerson(tx, kms, KEY_ARN, { ...base, address: "1 Sample Lane" }),
      ).rejects.toMatchObject({
        code: "invalid_input",
      });
      // The three fields that only the family path may set are refused outright.
      for (const extra of [
        { birthYear: 2015 },
        { relationship: "Son" },
        { addedByPersonId: newId() },
      ]) {
        await expect(
          createPerson(tx, kms, KEY_ARN, { ...base, ...extra } as never),
        ).rejects.toMatchObject({ code: "invalid_input" });
      }
    });
  });
});

describe("add a family member: what a child's request leaves behind", () => {
  it("stores an email, phone or address sent with a child nowhere, and never repeats them", async () => {
    await withTenant("fam-child-canary", async (tx, kms) => {
      const who = await makeCaller(tx, kms, { family: true });
      const result = await add(tx, kms, who, {
        relationship: "Son",
        givenName: "Pip",
        birthYear: 2016,
        email: "canary.child@example.test",
        phone: "+61400999888",
        address: "99 Canary Crescent",
      });
      const child = await row(tx, result.personId);
      expect(child.email).toBeNull();
      expect(child.email_bidx).toBeNull();
      expect(child.phone).toBeNull();
      expect(child.phone_bidx).toBeNull();
      expect(child.address).toBeNull();
      const written = await everythingWritten(tx);
      for (const canary of ["canary.child", "61400999888", "Canary Crescent"]) {
        expect(written).not.toContain(canary);
      }
      // An unusable value sent with a child is not a refusal either.
      await expect(
        add(tx, kms, who, {
          relationship: "Son",
          givenName: "Pat",
          birthYear: 2016,
          email: "nope",
          phone: "1",
        }),
      ).resolves.toMatchObject({ isChild: true });
    });
  });

  it("records that an adult added in the app joined the family, and nothing for a child", async () => {
    await withTenant("fam-joined", async (tx, kms) => {
      const who = await makeCaller(tx, kms, { family: true });
      const adult = await add(tx, kms, who, { relationship: "Spouse", givenName: "Tom" });
      const child = await add(tx, kms, who, {
        relationship: "Son",
        givenName: "Pip",
        birthYear: 2015,
      });
      const joined = await tx<
        { kind: string; actor_user_id: string | null; detail: { householdId: string } | null }[]
      >`
        select kind, actor_user_id::text as actor_user_id, detail
        from app.person_activity
        where person_id = ${adult.personId}::uuid and kind in ('household_joined', 'household_left')
      `;
      expect(joined).toEqual([
        {
          kind: "household_joined",
          actor_user_id: who.accountId,
          detail: { householdId: who.householdId },
        },
      ]);
      const forChild = await tx<{ count: number }[]>`
        select count(*)::int as count from app.person_activity
        where person_id = ${child.personId}::uuid and kind in ('household_joined', 'household_left')
      `;
      expect(forChild[0]!.count).toBe(0);
      // The household_moved audit row belongs to moving a person; people.family.member_added is the
      // audit of this add.
      const moved = await tx<{ count: number }[]>`
        select count(*)::int as count from app.audit_events
        where action = 'people.person.household_moved' and ${adult.personId} = any(target_ids::text[])
      `;
      expect(moved[0]!.count).toBe(0);
    });
  });

  it("writes one ids-only audit row for the add, with the account as actor", async () => {
    await withTenant("fam-audit", async (tx, kms) => {
      const who = await makeCaller(tx, kms, { family: true });
      const result = await add(tx, kms, who, { relationship: "Spouse", givenName: "Tom" });
      const rows = await tx<
        {
          action: string;
          purpose: string;
          actor_kind: string;
          actor_id: string;
          target_ids: string[];
        }[]
      >`
        select action, purpose, actor_kind, actor_id::text as actor_id, target_ids::text[] as target_ids
        from app.audit_events where action = 'people.family.member_added'
      `;
      expect(rows).toEqual([
        {
          action: "people.family.member_added",
          purpose: "people.family.member_added",
          actor_kind: "user",
          actor_id: who.accountId,
          target_ids: [who.householdId, result.personId],
        },
      ]);
      expect(JSON.stringify(rows)).not.toContain("Tom");
    });
  });
});

describe("add a family member: a clashing email or phone", () => {
  async function holder(tx: AppTransaction, kms: Kms) {
    const home = await createHousehold(tx, kms, KEY_ARN, {
      now: NOW,
      label: "Other Home",
      actorUserId: null,
    });
    const other = await createPerson(tx, kms, KEY_ARN, {
      now: NOW,
      declaredAdult: true,
      householdId: home.householdId,
      dateOfBirth: null,
      givenName: "Olive",
      familyName: "Holder",
      email: "olive.holder@example.test",
      phone: "+61400555666",
      actorUserId: null,
    });
    return other.personId;
  }

  function strip<T extends { personId: string }>(value: T): T {
    return { ...value, personId: "" };
  }

  it("adds the person without the clashing value, leaves the other contact alone, and answers the same", async () => {
    await withTenant("fam-clash", async (tx, kms) => {
      const who = await makeCaller(tx, kms, { family: true });
      const otherId = await holder(tx, kms);
      const before = await row(tx, otherId);

      const clean = await add(tx, kms, who, {
        relationship: "Spouse",
        givenName: "Tom",
        email: "tom.clean@example.test",
        phone: "+61400777001",
      });
      const emailClash = await add(tx, kms, who, {
        relationship: "Spouse",
        givenName: "Tom",
        email: "OLIVE.holder@example.test",
        phone: "+61400777002",
      });
      const phoneClash = await add(tx, kms, who, {
        relationship: "Spouse",
        givenName: "Tom",
        email: "tom.phone@example.test",
        phone: "+61 400 555 666",
      });
      const bothClash = await add(tx, kms, who, {
        relationship: "Spouse",
        givenName: "Tom",
        email: "olive.holder@example.test",
        phone: "61400555666",
      });

      // The same value in every case: nothing says a value was dropped.
      for (const clashed of [emailClash, phoneClash, bothClash]) {
        expect(strip(clashed)).toEqual(strip(clean));
        expect(Object.keys(clashed).sort()).toEqual(Object.keys(clean).sort());
      }
      const emailRow = await row(tx, emailClash.personId);
      expect(emailRow.email).toBeNull();
      expect(emailRow.email_bidx).toBeNull();
      expect(emailRow.phone).not.toBeNull();
      const phoneRow = await row(tx, phoneClash.personId);
      expect(phoneRow.phone).toBeNull();
      expect(phoneRow.email).not.toBeNull();
      const bothRow = await row(tx, bothClash.personId);
      expect(bothRow.email).toBeNull();
      expect(bothRow.phone).toBeNull();
      expect(bothRow.household_id).toBe(who.householdId);

      // The other contact is the same row, not linked, not changed.
      expect(await row(tx, otherId)).toEqual(before);
    });
  });

  it("drops a value that a hidden contact holds, and says nothing of it", async () => {
    await withTenant("fam-clash-hidden", async (tx, kms) => {
      const who = await makeCaller(tx, kms, { family: true });
      const otherId = await holder(tx, kms);
      await hidePerson(tx, { personId: otherId, actorUserId: newId() });
      const clean = await add(tx, kms, who, {
        relationship: "Spouse",
        givenName: "Tom",
        email: "tom.free@example.test",
      });
      const hiddenClash = await add(tx, kms, who, {
        relationship: "Spouse",
        givenName: "Tom",
        email: "olive.holder@example.test",
        phone: "+61400555666",
      });
      expect(strip(hiddenClash)).toEqual(strip(clean));
      const added = await row(tx, hiddenClash.personId);
      expect(added.email).toBeNull();
      expect(added.phone).toBeNull();
    });
  });
});

describe("add a family member: families and locks", () => {
  it("makes one family for a parishioner with none when two adds run at once", async () => {
    await withTenantScope("fam-two-adds", async ({ kms, inTx }) => {
      const who = await inTx((tx) => makeCaller(tx, kms));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let firstAdded!: () => void;
      const added = new Promise<void>((resolve) => {
        firstAdded = resolve;
      });
      const first = inTx(async (tx) => {
        await add(tx, kms, who, { relationship: "Spouse", givenName: "One" });
        firstAdded();
        await gate;
      });
      await added;
      let secondDone = false;
      const second = inTx(async (tx) => {
        await add(tx, kms, who, { relationship: "Parent", givenName: "Two" });
        secondDone = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      // The second waits on the caller's row while the first holds it.
      expect(secondDone).toBe(false);
      release();
      await Promise.all([first, second]);
      expect(secondDone).toBe(true);

      await inTx(async (tx) => {
        const families = await tx<
          { count: number }[]
        >`select count(*)::int as count from app.households`;
        expect(families[0]!.count).toBe(1);
        const caller = await row(tx, who.callerId);
        const inFamily = await tx<{ count: number }[]>`
          select count(*)::int as count from app.persons where household_id = ${caller.household_id}::uuid
        `;
        expect(inFamily[0]!.count).toBe(3);
      });
    });
  });

  it("locks the family first and the caller second, and reads the family again with the caller", async () => {
    await withTenantScope("fam-lock-order", async ({ kms, inTx }) => {
      const who = await inTx((tx) => makeCaller(tx, kms, { family: true }));
      let releaseHolder!: () => void;
      const holderGate = new Promise<void>((resolve) => {
        releaseHolder = resolve;
      });
      let holderLocked!: () => void;
      const locked = new Promise<void>((resolve) => {
        holderLocked = resolve;
      });
      // Another transaction holds the family FOR UPDATE.
      const holderTx = inTx(async (tx) => {
        await tx`select id from app.households where id = ${who.householdId}::uuid for update`;
        holderLocked();
        await holderGate;
      });
      await locked;
      let lockerDone = false;
      const lockerTx = inTx(async (tx) => {
        const family = await lockCallerFamilyIn(tx, who.callerId, "share");
        expect(family.householdId).toBe(who.householdId);
        lockerDone = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(lockerDone).toBe(false);
      // While it waits for the family it holds nothing on the caller: another transaction locks
      // and reads the caller at once.
      await inTx(async (tx) => {
        const free = await tx<{ id: string }[]>`
          select id::text as id from app.persons where id = ${who.callerId}::uuid for update nowait
        `;
        expect(free).toHaveLength(1);
      });
      releaseHolder();
      await Promise.all([holderTx, lockerTx]);
      expect(lockerDone).toBe(true);
    });
  });

  it("reports a family staff have deleted, and refuses an add with family_deleted", async () => {
    await withTenant("fam-deleted", async (tx, kms) => {
      const who = await makeCaller(tx, kms, { family: true });
      const home = await tx<
        { version: number }[]
      >`select version from app.households where id = ${who.householdId}::uuid`;
      await hideHousehold(tx, {
        householdId: who.householdId!,
        version: home[0]!.version,
        actorUserId: newId(),
      });
      for (const strength of ["share", "update"] as const) {
        const family = await lockCallerFamilyIn(tx, who.callerId, strength);
        expect(family).toMatchObject({
          personId: who.callerId,
          householdId: who.householdId,
          familyDeleted: true,
        });
      }
      await expect(add(tx, kms, who, { relationship: "Spouse" })).rejects.toMatchObject({
        code: "family_deleted",
      });
    });
  });

  it("reports a caller with no family, and refuses a caller who is not an adult contact", async () => {
    await withTenant("fam-lock-none", async (tx, kms) => {
      const who = await makeCaller(tx, kms);
      expect(await lockCallerFamilyIn(tx, who.callerId, "update")).toMatchObject({
        personId: who.callerId,
        householdId: null,
        familyDeleted: false,
        givenName: "Mary",
        familyName: "Quillfeather",
      });
      await expect(lockCallerFamilyIn(tx, newId(), "share")).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(lockCallerFamilyIn(tx, "not-an-id", "share")).rejects.toMatchObject({
        code: "invalid_input",
      });
    });
  });

  it("refuses a child whose first name is a word in the family's name, and adds no one", async () => {
    await withTenant("fam-label", async (tx, kms) => {
      const who = await makeCaller(tx, kms, { family: true, familyName: "Quillfeather" });
      await expect(
        add(tx, kms, who, { relationship: "Daughter", givenName: "Quillfeather", birthYear: 2016 }),
      ).rejects.toMatchObject({ code: "label_contains_child_name" });
      const children = await tx<{ count: number }[]>`
        select count(*)::int as count from app.persons where is_minor = true
      `;
      expect(children[0]!.count).toBe(0);
    });
  });
});

describe("add a family member: the daily limit", () => {
  it("refuses the 21st person added in 24 hours, removed people included, and allows it a day later", async () => {
    await withTenant("fam-limit", async (tx, kms) => {
      const who = await makeCaller(tx, kms, { family: true });
      let first: string | undefined;
      for (let i = 0; i < 20; i += 1) {
        const added = await add(tx, kms, who, {
          relationship: "Sibling",
          isChild: false,
          givenName: `Adult${i}`,
        });
        first ??= added.personId;
      }
      await expect(
        add(tx, kms, who, { relationship: "Spouse", givenName: "Late" }),
      ).rejects.toMatchObject({
        code: "add_limit_reached",
      });
      // Removing one does not make room.
      const gone = await row(tx, first!);
      await moveAdult(tx, {
        personId: first!,
        version: gone.version,
        householdId: null,
        actorUserId: null,
      });
      await expect(
        add(tx, kms, who, { relationship: "Spouse", givenName: "Late" }),
      ).rejects.toMatchObject({
        code: "add_limit_reached",
      });
      // Another parishioner's count is their own.
      const other = await makeCaller(tx, kms, { family: true, familyName: "Otherfield" });
      await expect(
        add(tx, kms, other, { relationship: "Spouse", givenName: "Free" }),
      ).resolves.toMatchObject({
        givenName: "Free",
      });
      // A day and a second later the first 20 no longer count.
      const later = new Date(NOW.getTime() + 24 * 60 * 60 * 1000 + 1000);
      await expect(
        addFamilyMemberIn(tx, kms, KEY_ARN, {
          now: later,
          actorUserId: who.accountId,
          callerPersonId: who.callerId,
          relationship: "Spouse",
          givenName: "Later",
          familyName: "Quillfeather",
        }),
      ).resolves.toMatchObject({ givenName: "Later" });
    });
  });
});

describe("edit a child known by year", () => {
  it("clears the year when a full date is set, and keeps it when no date is sent", async () => {
    await withTenant("fam-edit-year", async (tx, kms) => {
      const who = await makeCaller(tx, kms, { family: true });
      const added = await add(tx, kms, who, {
        relationship: "Son",
        givenName: "Pip",
        birthYear: 2015,
      });
      let child = await row(tx, added.personId);
      expect(child.age_basis).toBe("birth_year");
      expect(child.birth_year).not.toBeNull();

      await updateMinor(tx, kms, KEY_ARN, {
        personId: child.id,
        version: child.version,
        fields: { givenName: "Pippin" },
        clear: [],
        actorUserId: null,
        now: NOW,
      });
      child = await row(tx, added.personId);
      expect(child.age_basis).toBe("birth_year");
      expect(child.birth_year).not.toBeNull();
      expect(child.date_of_birth).toBeNull();

      await updateMinor(tx, kms, KEY_ARN, {
        personId: child.id,
        version: child.version,
        fields: { dateOfBirth: "2015-06-07" },
        clear: [],
        actorUserId: null,
        now: NOW,
      });
      child = await row(tx, added.personId);
      expect(child.age_basis).toBe("date_of_birth");
      expect(child.birth_year).toBeNull();
      expect(child.date_of_birth).not.toBeNull();
      expect(child.birthday_md).toBe(607);
    });
  });
});
