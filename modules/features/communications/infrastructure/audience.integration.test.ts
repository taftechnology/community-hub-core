import { newId, type AppTransaction } from "@community-hub/db";
import { createHousehold, createPerson, hidePerson, setPersonStatus } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { audienceQuery, countAudience } from "../public/index.js";
import { KEY_ARN, openHarness, type Harness, type Scope } from "../test/fixtures/harness.js";

// Who a broadcast goes to. Fixture people are synthetic.

const NOW = new Date(Date.now() - 3_600_000);
const actorUserId = newId();

let h: Harness;

beforeAll(async () => {
  h = await openHarness("audience");
}, 120_000);

afterAll(async () => {
  await h?.close();
});

async function adult(tx: AppTransaction, email: string | null): Promise<string> {
  const made = await createPerson(tx, h.kms, KEY_ARN, {
    now: NOW,
    declaredAdult: true,
    householdId: null,
    dateOfBirth: null,
    givenName: "Synthetic",
    familyName: "Adult",
    email,
    phone: null,
    actorUserId,
  });
  return made.personId;
}

async function block(scope: Scope, personId: string, emailOf: string | null): Promise<void> {
  // emailOf: the contact whose address index is copied, or null for a block with no address.
  await h.directSql`
    insert into app.email_unsubscribes
      (org_id, community_id, email_bidx, person_id, created_at, source)
    values (${scope.orgId}::uuid, ${scope.communityId}::uuid,
      (select email_bidx from app.persons where id = ${emailOf}::uuid), ${personId}::uuid,
      now(), 'link')
  `;
}

const count = (scope: Scope) => h.inScope(scope, (tx) => countAudience(tx, scope));

const reachable = (scope: Scope) =>
  h.inScope(scope, async (tx) => {
    const rows = await tx<{ person_id: string }[]>`
      select a.person_id::text as person_id from (${audienceQuery(tx, scope)}) a
      where not a.blocked
    `;
    return rows.map((row) => row.person_id).sort();
  });

describe("the audience", () => {
  it("is the community's active adults with an address", async () => {
    const scope = await h.newScope();
    const sibling = await h.newCommunityIn(scope.orgId);
    const other = await h.newScope();
    for (const outside of [sibling, other]) {
      await h.inScope(outside, (tx) => adult(tx, "outside@mail.example.test"));
    }
    const kept = await h.inScope(scope, async (tx) => {
      const included = await adult(tx, "in@mail.example.test");
      await adult(tx, null);
      const inactive = await adult(tx, "inactive@mail.example.test");
      await setPersonStatus(tx, {
        personId: inactive,
        version: 1,
        status: "inactive",
        actorUserId,
      });
      const deleted = await adult(tx, "deleted@mail.example.test");
      await hidePerson(tx, { personId: deleted, actorUserId });
      const household = await createHousehold(tx, h.kms, KEY_ARN, {
        now: NOW,
        label: "Quillonwick family",
        actorUserId,
      });
      const year = new Date().getUTCFullYear() - 8;
      const child = await createPerson(tx, h.kms, KEY_ARN, {
        now: NOW,
        declaredAdult: false,
        householdId: household.householdId,
        dateOfBirth: `${year}-01-01`,
        givenName: "Synthetic",
        familyName: "Child",
        email: "child@mail.example.test",
        phone: null,
        actorUserId,
      });
      expect(child.isMinor).toBe(true);
      return included;
    });

    expect(await reachable(scope)).toEqual([kept]);
    expect(await count(scope)).toEqual({ recipients: 1, unsubscribed: 0 });
  });

  it("leaves out a person blocked by contact or by address, and counts them", async () => {
    const scope = await h.newScope();
    const people = await h.inScope(scope, async (tx) => ({
      stays: await adult(tx, "stays@mail.example.test"),
      byPerson: await adult(tx, "moved@mail.example.test"),
      byAddress: await adult(tx, "blocked@mail.example.test"),
      // Blocked, but Inactive: not counted as left out only for unsubscribing.
      gone: await adult(tx, "gone@mail.example.test"),
    }));
    await block(scope, people.byPerson, null);
    // Another contact's block on the same address.
    await block(scope, newId(), people.byAddress);
    await block(scope, people.gone, people.gone);
    await h.inScope(scope, (tx) =>
      setPersonStatus(tx, {
        personId: people.gone,
        version: 1,
        status: "inactive",
        actorUserId,
      }),
    );

    expect(await reachable(scope)).toEqual([people.stays]);
    expect(await count(scope)).toEqual({ recipients: 1, unsubscribed: 2 });
  });

  it("is not blocked by another community's block list", async () => {
    const scope = await h.newScope();
    const sibling = await h.newCommunityIn(scope.orgId);
    const person = await h.inScope(scope, (tx) => adult(tx, "shared@mail.example.test"));
    await block(sibling, person, person);
    expect(await count(scope)).toEqual({ recipients: 1, unsubscribed: 0 });
  });
});
