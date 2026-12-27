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
import {
  addFamilyMemberIn,
  createHousehold,
  createPerson,
  hidePerson,
  lockPersonForDelete,
  openCommunityKeySession,
} from "@community-hub/people";

import {
  bootstrapOwner,
  enrolMember,
  memberAccess,
  selfDeleteMember,
  setMemberStatus,
} from "../public/index.js";
import { acceptInvitation, createInvitation } from "./invitations.js";
import { MemoryInvitationAddresses } from "./testing.js";

type Runtime = { productOnlyUrl: string; passwords: { app: string; platform: string } };
type Scope = { orgId: string; communityId: string };

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);
const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const REQUEST_ID = "99999999-9999-4999-8999-999999999999";
const NOW = new Date("2026-12-17T00:00:00+11:00");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

describe("member enrolment, re-check and self-delete", () => {
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let migrator: ReturnType<typeof createPlaintextDirectSql>;
  const kms = createLocalKmsPort();
  let counter = 0;

  beforeAll(async () => {
    const runtime = loadRuntime();
    migrator = createPlaintextDirectSql(runtime.productOnlyUrl);
    await applyProductMigrations(migrator);
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
  });

  afterAll(async () => {
    await app.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await migrator.end({ timeout: 1 });
  });

  function inScope<T>(scope: Scope, fn: (tx: AppTransaction) => Promise<T>): Promise<T> {
    return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, fn));
  }

  async function addCommunity(orgId: string): Promise<Scope> {
    const communityId = newId();
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}, ${`me-o-${orgId}`}, 'au', 'implicit')
        on conflict (id) do nothing
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}, ${orgId}, ${`me-c-${communityId}`}, 'au')
      `;
    });
    return { orgId, communityId };
  }

  async function adult(
    scope: Scope,
    options: { email?: string | null; minor?: boolean; householdId?: string | null } = {},
  ): Promise<{ personId: string; email: string | null; householdId: string | null }> {
    counter += 1;
    const email = options.email === undefined ? `member.${counter}@example.test` : options.email;
    return inScope(scope, async (tx) => {
      let householdId = options.householdId ?? null;
      if (options.minor === true && householdId === null) {
        householdId = (
          await createHousehold(tx, kms, KEY_ARN, { now: NOW, label: null, actorUserId: null })
        ).householdId;
      }
      const made = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: options.minor !== true,
        householdId,
        dateOfBirth: options.minor === true ? "2014-03-02" : null,
        givenName: "Pat",
        familyName: "Parishioner",
        email,
        phone: null,
        actorUserId: null,
        source: "mobile_app",
      });
      return { personId: made.personId, email, householdId };
    });
  }

  async function bidx(scope: Scope, email: string): Promise<Uint8Array> {
    return inScope(scope, async (tx) => {
      const session = await openCommunityKeySession(tx, kms, KEY_ARN, { create: true });
      return (await session.contactIndexes({ email, phone: null })).emailBidx as Uint8Array;
    });
  }

  // A role reaches an app member only through an invitation they accept.
  async function roleByInvitation(scope: Scope, inviter: string, userId: string) {
    const stub = new MemoryInvitationAddresses(() => NOW);
    const invitationId = newId();
    const address = `staff-${invitationId.slice(-12)}@example.test`;
    const created = await inScope(scope, (tx) =>
      createInvitation(tx, stub, {
        invitationId,
        actorUserId: inviter,
        address,
        roleKey: "community_admin",
        now: NOW,
      }),
    );
    stub.userAddresses.set(userId, address);
    await inScope(scope, (tx) =>
      acceptInvitation(tx, stub, {
        token: created.token,
        code: created.code,
        userId,
        now: NOW,
      }),
    );
  }

  async function enrol(scope: Scope, userId: string, email: string) {
    const emailBidx = await bidx(scope, email);
    return inScope(scope, (tx) => enrolMember(tx, { userId, emailBidx, now: NOW }));
  }

  async function rows<T extends object>(scope: Scope, query: (tx: AppTransaction) => Promise<T[]>) {
    return withAppTransaction(migrator, scope, query);
  }

  async function newParish() {
    const orgId = newId();
    const scope = await addCommunity(orgId);
    return { orgId, scope };
  }

  it("enrols a new account: membership first with source mobile_app, then the link, no role", async () => {
    const { scope } = await newParish();
    const person = await adult(scope);
    const userId = newId();
    const result = await enrol(scope, userId, person.email!);
    expect(result).toEqual({ kind: "enrolled", personId: person.personId });

    const membership = await rows(
      scope,
      (tx) => tx<{ source: string; status: string }[]>`
      select source, status from app.organisation_members where user_id = ${userId}::uuid
    `,
    );
    expect(membership).toEqual([{ source: "mobile_app", status: "active" }]);
    const links = await rows(
      scope,
      (tx) => tx<{ person_id: string }[]>`
      select person_id::text from app.user_links where user_id = ${userId}::uuid
    `,
    );
    expect(links).toEqual([{ person_id: person.personId }]);
    const grants = await rows(
      scope,
      (tx) => tx<{ n: number }[]>`
      select (
        (select count(*) from app.organisation_role_grants where user_id = ${userId}::uuid) +
        (select count(*) from app.community_role_grants where user_id = ${userId}::uuid)
      )::int as n
    `,
    );
    expect(grants[0]?.n).toBe(0);
    expect(await inScope(scope, (tx) => memberAccess(tx, userId))).toEqual({
      kind: "ok",
      personId: person.personId,
    });
  });

  it("uses the existing link of an account that is already enrolled, whatever the typed address", async () => {
    const { scope } = await newParish();
    const person = await adult(scope);
    const userId = newId();
    await enrol(scope, userId, person.email!);
    const again = await enrol(scope, userId, "someone.else@example.test");
    expect(again).toEqual({ kind: "enrolled", personId: person.personId });
  });

  it("refuses an address with no visible adult contact", async () => {
    const { scope } = await newParish();
    expect(await enrol(scope, newId(), "nobody@example.test")).toEqual({ kind: "no_contact" });
    const members = await rows(
      scope,
      (tx) => tx<{ n: number }[]>`
      select count(*)::int as n from app.organisation_members where org_id = ${scope.orgId}::uuid
    `,
    );
    expect(members[0]?.n).toBe(0);
  });

  it("does not enrol a hidden contact", async () => {
    const { scope } = await newParish();
    const person = await adult(scope);
    await inScope(scope, async (tx) => {
      await lockPersonForDelete(tx, { personId: person.personId, version: 1 });
      await hidePerson(tx, { personId: person.personId, actorUserId: newId() });
    });
    const userId = newId();
    expect(await enrol(scope, userId, person.email!)).toEqual({ kind: "no_contact" });
    const members = await rows(
      scope,
      (tx) => tx<{ n: number }[]>`
      select count(*)::int as n from app.organisation_members where user_id = ${userId}::uuid
    `,
    );
    expect(members[0]?.n).toBe(0);
  });

  it("does not enrol a minor, even when the address matches a minor's row", async () => {
    const { scope } = await newParish();
    const minor = await adult(scope, { minor: true, email: "kid@example.test" });
    const userId = newId();
    expect(await enrol(scope, userId, minor.email!)).toEqual({ kind: "no_contact" });
  });

  it("does not match by phone: an address that only a phone matches finds nothing", async () => {
    const { scope } = await newParish();
    counter += 1;
    await inScope(scope, async (tx) => {
      await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: true,
        householdId: null,
        dateOfBirth: null,
        givenName: "Phone",
        familyName: "Only",
        email: null,
        phone: "0491 570 333",
        actorUserId: null,
      });
    });
    expect(await enrol(scope, newId(), "phone.only@example.test")).toEqual({ kind: "no_contact" });
  });

  it("refuses an account whose membership is deactivated, and writes nothing", async () => {
    const { scope } = await newParish();
    const person = await adult(scope);
    const userId = newId();
    await enrol(scope, userId, person.email!);
    const owner = newId();
    await inScope(scope, (tx) =>
      bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
    );
    await inScope(scope, (tx) =>
      setMemberStatus(tx, { now: NOW, userId, status: "deactivated", actorUserId: owner }),
    );
    expect(await enrol(scope, userId, person.email!)).toEqual({ kind: "blocked" });
    expect(await inScope(scope, (tx) => memberAccess(tx, userId))).toEqual({
      kind: "blocked",
      personId: person.personId,
    });
    // A deactivated membership with no link is blocked too.
    const second = await adult(scope);
    expect(await enrol(scope, userId, second.email!)).toEqual({ kind: "blocked" });
  });

  it("links an account that is a member elsewhere in the organisation to this community's contact", async () => {
    const { orgId, scope } = await newParish();
    const other = await addCommunity(orgId);
    const inOther = await adult(other);
    const inThis = await adult(scope, { email: "second.parish@example.test" });
    const userId = newId();
    await enrol(other, userId, inOther.email!);
    const result = await enrol(scope, userId, inThis.email!);
    expect(result).toEqual({ kind: "enrolled", personId: inThis.personId });
    const members = await rows(
      scope,
      (tx) => tx<{ n: number }[]>`
      select count(*)::int as n from app.organisation_members where user_id = ${userId}::uuid
    `,
    );
    expect(members[0]?.n).toBe(1);
  });

  it("answers no_contact when the contact is already linked to another account", async () => {
    const { scope } = await newParish();
    const person = await adult(scope);
    await enrol(scope, newId(), person.email!);
    expect(await enrol(scope, newId(), person.email!)).toEqual({ kind: "no_contact" });
  });

  describe("the per-call re-check", () => {
    it("stops when the contact is hidden", async () => {
      const { scope } = await newParish();
      const person = await adult(scope);
      const userId = newId();
      await enrol(scope, userId, person.email!);
      await migrator`
        update app.persons set deleted_at = now(), deleted_by = ${newId()}
        where id = ${person.personId}::uuid
      `;
      expect(await inScope(scope, (tx) => memberAccess(tx, userId))).toEqual({ kind: "none" });
    });

    it("stops when the linked contact is a minor", async () => {
      const { scope } = await newParish();
      const person = await adult(scope);
      const userId = newId();
      await enrol(scope, userId, person.email!);
      const child = await adult(scope, { minor: true, email: "kid.link@example.test" });
      await migrator`
        update app.user_links set person_id = ${child.personId}::uuid
        where user_id = ${userId}::uuid
      `;
      expect(await inScope(scope, (tx) => memberAccess(tx, userId))).toEqual({ kind: "none" });
    });

    it("stops after a block and returns after an unblock", async () => {
      const { scope } = await newParish();
      const person = await adult(scope);
      const userId = newId();
      await enrol(scope, userId, person.email!);
      const owner = newId();
      await inScope(scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );
      await inScope(scope, (tx) =>
        setMemberStatus(tx, { now: NOW, userId, status: "deactivated", actorUserId: owner }),
      );
      expect((await inScope(scope, (tx) => memberAccess(tx, userId))).kind).toBe("blocked");
      await inScope(scope, (tx) =>
        setMemberStatus(tx, { now: NOW, userId, status: "active", actorUserId: owner }),
      );
      expect((await inScope(scope, (tx) => memberAccess(tx, userId))).kind).toBe("ok");
    });

    it("is none for an account with no link", async () => {
      const { scope } = await newParish();
      expect(await inScope(scope, (tx) => memberAccess(tx, newId()))).toEqual({ kind: "none" });
    });
  });

  describe("selfDeleteMember", () => {
    it("deletes the contact, the link and the membership, and writes one audit row with ids only", async () => {
      const { scope } = await newParish();
      const person = await adult(scope);
      const userId = newId();
      await enrol(scope, userId, person.email!);
      const result = await inScope(scope, (tx) => selfDeleteMember(tx, { userId }));
      expect(result).toEqual({ personId: person.personId, accountStillUsed: false });
      const left = await rows(
        scope,
        (tx) => tx<{ n: number }[]>`
        select (
          (select count(*) from app.persons where id = ${person.personId}::uuid) +
          (select count(*) from app.user_links where user_id = ${userId}::uuid) +
          (select count(*) from app.organisation_members where user_id = ${userId}::uuid)
        )::int as n
      `,
      );
      expect(left[0]?.n).toBe(0);
      const audit = await rows(
        scope,
        (tx) => tx<{ actor_id: string; target_ids: string[]; purpose: string }[]>`
        select actor_id::text, target_ids::text[] as target_ids, purpose
        from app.audit_events
        where action = 'access.member.self_deleted' and actor_id = ${userId}::uuid
      `,
      );
      expect(audit).toHaveLength(1);
      expect(audit[0]?.actor_id).toBe(userId);
      expect(audit[0]?.target_ids.sort()).toEqual([person.personId, userId].sort());
    });

    it("keeps the membership and reports the account used when it has another link in the organisation", async () => {
      const { orgId, scope } = await newParish();
      const other = await addCommunity(orgId);
      const here = await adult(scope);
      const there = await adult(other);
      const userId = newId();
      await enrol(other, userId, there.email!);
      await enrol(scope, userId, here.email!);
      const result = await inScope(scope, (tx) => selfDeleteMember(tx, { userId }));
      expect(result.accountStillUsed).toBe(true);
      const members = await rows(
        scope,
        (tx) => tx<{ n: number }[]>`
        select count(*)::int as n from app.organisation_members where user_id = ${userId}::uuid
      `,
      );
      expect(members[0]?.n).toBe(1);
    });

    it("refuses an account that holds a role, as staff_account, and deletes nothing", async () => {
      const { scope } = await newParish();
      const person = await adult(scope);
      const userId = newId();
      const owner = newId();
      await inScope(scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );
      await enrol(scope, userId, person.email!);
      await roleByInvitation(scope, owner, userId);
      await expect(inScope(scope, (tx) => selfDeleteMember(tx, { userId }))).rejects.toMatchObject({
        code: "staff_account",
      });
      const kept = await rows(
        scope,
        (tx) => tx<{ n: number }[]>`
        select count(*)::int as n from app.persons where id = ${person.personId}::uuid
      `,
      );
      expect(kept[0]?.n).toBe(1);
    });

    it("refuses a sole guardian of a child, as sole_guardian, and allows it with a second guardian", async () => {
      const { scope } = await newParish();
      const householdId = await inScope(
        scope,
        async (tx) =>
          (await createHousehold(tx, kms, KEY_ARN, { now: NOW, label: null, actorUserId: null }))
            .householdId,
      );
      const parent = await adult(scope, { householdId });
      const second = await adult(scope, { householdId });
      const child = await adult(scope, { minor: true, householdId, email: "child@example.test" });
      const userId = newId();
      await enrol(scope, userId, parent.email!);
      const guard = (guardian: string) =>
        withAppTransaction(app, scope, async (tx) => {
          await tx`
            insert into app.guardian_links (id, org_id, community_id, household_id, guardian_person_id, child_person_id, consent, pickup, view, manage)
            values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${householdId}, ${guardian}, ${child.personId}, true, false, true, false)
          `;
        });
      await guard(parent.personId);
      await expect(inScope(scope, (tx) => selfDeleteMember(tx, { userId }))).rejects.toMatchObject({
        code: "sole_guardian",
      });
      await guard(second.personId);
      const result = await inScope(scope, (tx) => selfDeleteMember(tx, { userId }));
      expect(result.personId).toBe(parent.personId);
    });

    it("deletes a contact staff have hidden as before, and still refuses a hidden staff contact as staff_account", async () => {
      const { scope } = await newParish();
      const hidden = await adult(scope);
      const userId = newId();
      await enrol(scope, userId, hidden.email!);
      await inScope(scope, (tx) =>
        hidePerson(tx, { personId: hidden.personId, actorUserId: newId() }),
      );
      const result = await inScope(scope, (tx) => selfDeleteMember(tx, { userId }));
      expect(result.personId).toBe(hidden.personId);

      const staffPerson = await adult(scope);
      const staffId = newId();
      const owner = newId();
      await inScope(scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );
      await enrol(scope, staffId, staffPerson.email!);
      await roleByInvitation(scope, owner, staffId);
      await inScope(scope, (tx) =>
        hidePerson(tx, { personId: staffPerson.personId, actorUserId: newId() }),
      );
      await expect(
        inScope(scope, (tx) => selfDeleteMember(tx, { userId: staffId })),
      ).rejects.toMatchObject({ code: "staff_account" });
    });

    it("waits for an add in progress and audits the family members it then deletes", async () => {
      const { scope } = await newParish();
      const householdId = await inScope(
        scope,
        async (tx) =>
          (await createHousehold(tx, kms, KEY_ARN, { now: NOW, label: null, actorUserId: null }))
            .householdId,
      );
      const parent = await adult(scope, { householdId });
      const userId = newId();
      await enrol(scope, userId, parent.email!);

      // An add is in progress: it holds the family and has made its row, which is not committed.
      let added!: () => void;
      const addedSignal = new Promise<void>((resolve) => {
        added = resolve;
      });
      let release!: () => void;
      const releaseSignal = new Promise<void>((resolve) => {
        release = resolve;
      });
      let spouseId = "";
      const adding = inScope(scope, async (tx) => {
        const made = await addFamilyMemberIn(tx, kms, KEY_ARN, {
          now: NOW,
          actorUserId: userId,
          callerPersonId: parent.personId,
          relationship: "Spouse",
          givenName: "Sam",
          familyName: "Parishioner",
        });
        spouseId = made.personId;
        added();
        await releaseSignal;
      });
      await addedSignal;

      let finished = false;
      const deleting = inScope(scope, (tx) => selfDeleteMember(tx, { userId })).then((result) => {
        finished = true;
        return result;
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(finished).toBe(false);
      release();
      await adding;
      await deleting;

      const left = await rows(
        scope,
        (tx) => tx<{ n: number }[]>`
        select count(*)::int as n from app.persons
        where id = any(${[parent.personId, spouseId]}::uuid[])
      `,
      );
      expect(left[0]?.n).toBe(0);
      const audit = await rows(
        scope,
        (tx) => tx<{ target_ids: string[] }[]>`
        select target_ids::text[] as target_ids from app.audit_events
        where action = 'access.member.self_deleted' and actor_id = ${userId}::uuid
      `,
      );
      expect(audit).toHaveLength(1);
      expect([...(audit[0]?.target_ids ?? [])].sort()).toEqual(
        [userId, parent.personId, spouseId].sort(),
      );
    });

    it("refuses an account with no link as not_linked", async () => {
      const { scope } = await newParish();
      await expect(
        inScope(scope, (tx) => selfDeleteMember(tx, { userId: newId() })),
      ).rejects.toMatchObject({ code: "not_linked" });
    });
  });
});
