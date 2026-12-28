import { newId, type AppTransaction } from "@community-hub/db";
import { createHousehold, createPerson, hidePerson, setPersonStatus } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  audienceQuery,
  blockRecipient,
  countAudience,
  EVERYONE,
  resolveAudience,
  type AudienceChoice,
  type AudienceMembers,
} from "../public/index.js";
import { hashUnsubscribeToken } from "./sender.js";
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

const count = (scope: Scope, choice?: AudienceChoice, members?: AudienceMembers) =>
  h.inScope(scope, (tx) => countAudience(tx, scope, choice, members));

const reachable = (
  scope: Scope,
  choice: AudienceChoice = EVERYONE,
  members?: AudienceMembers,
  personId?: string,
) =>
  h.inScope(scope, async (tx) => {
    const resolved = await resolveAudience(tx, scope, choice, members, personId);
    const rows = await tx<{ person_id: string }[]>`
      select a.person_id::text as person_id from (${audienceQuery(tx, scope, resolved)}) a
      where not a.blocked
    `;
    return rows.map((row) => row.person_id).sort();
  });

// Stands for the groups and events modules: ids by group and by event.
function fakeMembers(
  groups: Record<string, string[]>,
  events: Record<string, string[]> = {},
  memberships: string[] = [],
): AudienceMembers {
  const narrow = (ids: string[], personId?: string) =>
    personId === undefined ? ids : ids.filter((id) => id === personId);
  return {
    async groupMemberIds(_tx, _scope, { groupIds, personId }) {
      const chosen = groupIds ?? Object.keys(groups);
      return narrow(
        chosen.flatMap((id) => groups[id] ?? []),
        personId,
      );
    },
    async rsvpPersonIds(_tx, _scope, { eventId, personId }) {
      return narrow(events[eventId] ?? [], personId);
    },
    async eventExists(_tx, _scope, { eventId }) {
      return eventId in events;
    },
    async activeMemberIds(_tx, _scope, { personId }) {
      return narrow(memberships, personId);
    },
  };
}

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

describe("a lifted unsubscribe", () => {
  // A sent recipient row for the contact, so blockRecipient has a link to act on.
  async function link(scope: Scope, personId: string) {
    const broadcastId = newId();
    const token = newId();
    await h.directSql`
      insert into app.broadcasts
        (org_id, community_id, id, client_key, created_by, status, subject, body, scheduled_at,
         next_attempt_at)
      values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${broadcastId}::uuid,
        ${newId()}::uuid, ${actorUserId}::uuid, 'sent', ${Buffer.alloc(32)}, ${Buffer.alloc(32)},
        now(), now())
    `;
    await h.directSql`
      insert into app.broadcast_recipients
        (org_id, community_id, broadcast_id, person_id, status, attempted_at, token_hash)
      values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${broadcastId}::uuid,
        ${personId}::uuid, 'sent', now(), ${hashUnsubscribeToken(token)})
    `;
    return { broadcastId, token };
  }

  const unsubscribe = (scope: Scope, input: { broadcastId: string; token: string }) =>
    h.inScope(scope, (tx) => blockRecipient(tx, scope, { ...input, now: new Date() }));

  // What a confirmed newsletter sign-up will do.
  const lift = (scope: Scope) =>
    h.directSql`
      update app.email_unsubscribes set lifted_at = now()
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    `;

  async function signUp(scope: Scope, personId: string, bidxOf: string, confirmed: boolean) {
    const id = newId();
    const sealed = confirmed ? null : Buffer.alloc(32);
    await h.directSql`
      insert into app.newsletter_sign_ups
        (org_id, community_id, id, email, given_name, family_name, email_bidx, token_hash,
         person_id, wording_version, created_at, confirmed_at)
      values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${id}::uuid, ${sealed}, ${sealed},
        ${sealed}, (select email_bidx from app.persons where id = ${bidxOf}::uuid),
        ${hashUnsubscribeToken(id)}, ${confirmed ? personId : null}::uuid, 1, now(),
        case when ${confirmed}::boolean then now() end)
    `;
    return id;
  }

  const ended = async (id: string) => {
    const rows = await h.directSql<{ ended_at: Date | null }[]>`
      select ended_at from app.newsletter_sign_ups where id = ${id}::uuid
    `;
    return rows[0]?.ended_at ?? null;
  };

  it("does not count, and unsubscribing again blocks again", async () => {
    const scope = await h.newScope();
    const person = await h.inScope(scope, (tx) => adult(tx, "again@mail.example.test"));
    const sent = await link(scope, person);

    expect(await unsubscribe(scope, sent)).toBe(true);
    expect(await count(scope)).toEqual({ recipients: 0, unsubscribed: 1 });
    await lift(scope);
    expect(await count(scope)).toEqual({ recipients: 1, unsubscribed: 0 });

    expect(await unsubscribe(scope, sent)).toBe(true);
    expect(await reachable(scope)).toEqual([]);
    expect(await count(scope)).toEqual({ recipients: 0, unsubscribed: 1 });
  });

  it("ends the confirmed newsletter of that contact and that address, once", async () => {
    const scope = await h.newScope();
    const sibling = await h.newCommunityIn(scope.orgId);
    const people = await h.inScope(scope, async (tx) => ({
      clicks: await adult(tx, "clicks@mail.example.test"),
      other: await adult(tx, "other@mail.example.test"),
    }));
    const byPerson = await signUp(scope, people.clicks, people.other, true);
    const byAddress = await signUp(scope, people.other, people.clicks, true);
    const someoneElse = await signUp(scope, people.other, people.other, true);
    const unconfirmed = await signUp(scope, people.clicks, people.clicks, false);
    const elsewhere = await signUp(sibling, people.clicks, people.clicks, true);
    const sent = await link(scope, people.clicks);

    await unsubscribe(scope, sent);

    const first = await ended(byPerson);
    expect(first).not.toBeNull();
    expect(await ended(byAddress)).not.toBeNull();
    for (const untouched of [someoneElse, unconfirmed, elsewhere]) {
      expect(await ended(untouched)).toBeNull();
    }

    // The first end time stands, because the 1-year retention counts from it.
    await unsubscribe(scope, sent);
    expect(await ended(byPerson)).toEqual(first);
  });
});

describe("each choice of audience", () => {
  async function people() {
    const scope = await h.newScope();
    const made = await h.inScope(scope, async (tx) => {
      const active = await adult(tx, "active@mail.example.test");
      const second = await adult(tx, "second@mail.example.test");
      const unsubscribed = await adult(tx, "unsubscribed@mail.example.test");
      const inactive = await adult(tx, "quiet@mail.example.test");
      await setPersonStatus(tx, {
        personId: inactive,
        version: 1,
        status: "inactive",
        actorUserId,
      });
      const household = await createHousehold(tx, h.kms, KEY_ARN, {
        now: NOW,
        label: "Quillonwick family",
        actorUserId,
      });
      const child = await createPerson(tx, h.kms, KEY_ARN, {
        now: NOW,
        declaredAdult: false,
        householdId: household.householdId,
        dateOfBirth: `${new Date().getUTCFullYear() - 8}-01-01`,
        givenName: "Synthetic",
        familyName: "Child",
        email: "kid@mail.example.test",
        phone: null,
        actorUserId,
      });
      return { active, second, unsubscribed, inactive, minor: child.personId };
    });
    await block(scope, made.unsubscribed, made.unsubscribed);
    return { scope, ...made };
  }

  const choices = async () => {
    const who = await people();
    const all = [who.active, who.unsubscribed, who.inactive, who.minor];
    const groupId = newId();
    const eventId = newId();
    // "second" is in another group only.
    const members = fakeMembers(
      { [groupId]: all, [newId()]: [who.second] },
      { [eventId]: all },
      all,
    );
    const chosen: [AudienceChoice, string[]][] = [
      [{ audience: "contacts", ids: all }, [who.active]],
      [{ audience: "groups", ids: [groupId] }, [who.active]],
      [{ audience: "all_groups", ids: [] }, [who.active, who.second].sort()],
      [{ audience: "event_rsvps", ids: [eventId] }, [who.active]],
      [{ audience: "members", ids: [] }, [who.active]],
    ];
    return { ...who, members, chosen };
  };

  it("leaves out a minor, an Inactive contact and anyone who unsubscribed", async () => {
    const { scope, members, chosen, minor, unsubscribed, active } = await choices();
    for (const [choice, expected] of chosen) {
      expect(await reachable(scope, choice, members)).toEqual(expected);
      expect(await count(scope, choice, members)).toEqual({
        recipients: expected.length,
        unsubscribed: 1,
      });
      // The check of one person gives the same answer.
      expect(await reachable(scope, choice, members, active)).toEqual([active]);
      for (const personId of [minor, unsubscribed]) {
        expect(await reachable(scope, choice, members, personId)).toEqual([]);
      }
    }
  });

  it("reaches nobody when the choice has no members", async () => {
    const { scope } = await people();
    const members = fakeMembers({});
    expect(await reachable(scope, { audience: "all_groups", ids: [] }, members)).toEqual([]);
    expect(await reachable(scope, { audience: "groups", ids: [newId()] }, members)).toEqual([]);
    expect(await reachable(scope, { audience: "event_rsvps", ids: [newId()] }, members)).toEqual(
      [],
    );
    expect(await reachable(scope, { audience: "members", ids: [] }, members)).toEqual([]);
  });

  it("never reaches another community's contact by id", async () => {
    const { scope } = await people();
    const elsewhere = await people();
    expect(await reachable(scope, { audience: "contacts", ids: [elsewhere.active] })).toEqual([]);
  });

  it("takes an Inactive contact into Everyone only with a confirmed newsletter for their address", async () => {
    const { scope, members, chosen, active, second, inactive } = await choices();
    const signUp = (bidxOf: string, state: "confirmed" | "unconfirmed" | "ended") => {
      const id = newId();
      const open = state === "unconfirmed";
      const sealed = open ? Buffer.alloc(32) : null;
      return h.directSql`
        insert into app.newsletter_sign_ups
          (org_id, community_id, id, email, given_name, family_name, email_bidx, token_hash,
           person_id, wording_version, created_at, confirmed_at, ended_at)
        values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${id}::uuid, ${sealed},
          ${sealed}, ${sealed},
          (select email_bidx from app.persons where id = ${bidxOf}::uuid),
          ${hashUnsubscribeToken(id)}, ${open ? null : inactive}::uuid, 1, now(),
          case when ${!open}::boolean then now() end,
          case when ${state === "ended"}::boolean then now() end)
      `;
    };
    const everyone = [active, second].sort();
    const withInactive = [active, second, inactive].sort();

    // Confirmed for another address, not confirmed, or ended: not brought in.
    await signUp(active, "confirmed");
    await signUp(inactive, "unconfirmed");
    await signUp(inactive, "ended");
    expect(await reachable(scope)).toEqual(everyone);

    await signUp(inactive, "confirmed");
    expect(await reachable(scope)).toEqual(withInactive);
    expect(await reachable(scope, EVERYONE, undefined, inactive)).toEqual([inactive]);
    for (const [choice, expected] of chosen) {
      expect(await reachable(scope, choice, members)).toEqual(expected);
    }
  });
});
