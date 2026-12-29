import { newId, type AppTransaction } from "@community-hub/db";
import { createHousehold, createPerson, hidePerson, setPersonStatus } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  countPushAudience,
  itemChanged,
  listBroadcasts,
  pushAudienceQuery,
  readAnnouncements,
  removePushDevice,
  resolveAudience,
  savePushDevice,
  type AudienceChoice,
  type AudienceMembers,
  type ItemChange,
  type SavePushDeviceInput,
} from "../public/index.js";
import { KEY_ARN, openHarness, type Harness, type Scope } from "../test/fixtures/harness.js";

// Push: the two channels beside each other, the phones that said yes, and who is reached.

const userId = newId();
const HOUR = 3_600_000;
const NOW = new Date("2031-03-04T05:06:07.000Z");
const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR);
const APP = "synthetic-app";

let h: Harness;

beforeAll(async () => {
  h = await openHarness("push");
}, 120_000);

afterAll(async () => {
  await h?.close();
});

// ---- The two channels ----

const PUSH_ON = { on: true, audience: "everyone", ids: [] };

function change(id: string, over: Partial<ItemChange> = {}): ItemChange {
  return {
    type: "event",
    id,
    wasLive: false,
    liveAt: NOW,
    wasDueAt: null,
    over: false,
    actorUserId: userId,
    pushEnabled: true,
    now: NOW,
    ...over,
  };
}

const apply = (scope: Scope, id: string, over: Partial<ItemChange> = {}) =>
  h.inScope(scope, (tx) => itemChanged(tx, scope, change(id, over)));

const read = (scope: Scope, id: string, withIds = false) =>
  h.inScope(scope, async (tx) =>
    (await readAnnouncements(tx, scope, { type: "event", itemIds: [id], withIds })).get(id),
  );

const queued = async (scope: Scope, id: string) =>
  (
    await h.directSql<{ channel: string; status: string }[]>`
      select channel, status from app.broadcasts
      where org_id = ${scope.orgId}::uuid and item_id = ${id}::uuid
      order by channel
    `
  ).map((row) => `${row.channel}:${row.status}`);

const audits = async (scope: Scope) =>
  (
    await h.directSql<{ action: string }[]>`
      select action from app.audit_events where org_id = ${scope.orgId}::uuid order by action
    `
  ).map((row) => row.action);

describe("email and push", () => {
  it("are each sent by their own switch", async () => {
    const scope = await h.newScope();
    const emailOnly = newId();
    const pushOnly = newId();
    expect(
      await apply(scope, emailOnly, { setting: { email: true, push: { on: false } } }),
    ).toEqual({ email: "queues", push: "none" });
    expect(await apply(scope, pushOnly, { setting: { email: false, push: PUSH_ON } })).toEqual({
      email: "none",
      push: "queues",
    });
    expect(await queued(scope, emailOnly)).toEqual(["email:scheduled"]);
    expect(await queued(scope, pushOnly)).toEqual(["push:scheduled"]);
    expect(await read(scope, emailOnly)).toMatchObject({
      email: true,
      outcome: "queued",
      push: { on: false, outcome: "skipped", message: null },
    });
    expect(await read(scope, pushOnly)).toMatchObject({
      email: false,
      outcome: "skipped",
      message: null,
      push: { on: true, audience: "everyone", outcome: "queued" },
    });
  });

  it("audit push under its own names, with ids only", async () => {
    const scope = await h.newScope();
    const id = newId();
    const contact = newId();
    const setting = { email: false, push: { on: true, audience: "contacts", ids: [contact] } };
    await apply(scope, id, { liveAt: at(24), setting });
    await apply(scope, id, { liveAt: null });
    expect(await audits(scope)).toEqual([
      "communications.push_announcement.audience_changed",
      "communications.push_announcement.enabled",
      "communications.push_announcement.queued",
      "communications.push_announcement.stopped",
    ]);
    expect((await read(scope, id, true))?.push.ids).toEqual([contact]);
    expect((await read(scope, id))?.push.ids).toBeUndefined();
  });

  it("are both queued, and staff messages list neither", async () => {
    const scope = await h.newScope();
    const id = newId();
    expect(await apply(scope, id, { setting: { email: true, push: PUSH_ON } })).toEqual({
      email: "queues",
      push: "queues",
    });
    expect(await queued(scope, id)).toEqual(["email:scheduled", "push:scheduled"]);
    const page = await h.inScope(scope, (tx) =>
      listBroadcasts(tx, {
        ...scope,
        userId,
        kms: h.kms,
        keyArn: KEY_ARN,
        now: NOW,
      }),
    );
    expect(page.broadcasts).toEqual([]);
  });

  it("settles push as never sent when the service can't send as the item goes live", async () => {
    const scope = await h.newScope();
    const id = newId();
    const made = await apply(scope, id, {
      pushEnabled: false,
      setting: { email: true, push: PUSH_ON },
    });
    expect(made).toEqual({ email: "queues", push: "none" });
    expect(await queued(scope, id)).toEqual(["email:scheduled"]);
    expect((await read(scope, id))?.push).toMatchObject({ on: false, outcome: "skipped" });
    // Not kept for later.
    expect(await apply(scope, id, { wasLive: true, setting: { email: true } })).toEqual({
      email: "none",
      push: "none",
    });
    expect(await queued(scope, id)).toEqual(["email:scheduled"]);
  });

  it("withdraws a waiting push when the item goes live while the service can't send", async () => {
    const scope = await h.newScope();
    const id = newId();
    await apply(scope, id, { liveAt: at(24), setting: { email: false, push: PUSH_ON } });
    expect(await queued(scope, id)).toEqual(["push:scheduled"]);
    expect((await apply(scope, id, { pushEnabled: false })).push).toBe("none");
    expect(await queued(scope, id)).toEqual(["push:stopped"]);
    expect((await read(scope, id))?.push.outcome).toBe("skipped");
  });

  it.each(["notice", "event", "bulletin"] as const)(
    "queues and moves nothing for a future %s while push can't be sent",
    async (type) => {
      const scope = await h.newScope();
      const id = newId();
      const off = { type, pushEnabled: false };
      const state = async () =>
        (await h.inScope(scope, (tx) => readAnnouncements(tx, scope, { type, itemIds: [id] }))).get(
          id,
        )?.push;
      const setting = { email: false, push: PUSH_ON };
      // A bulletin has no message before it is published, only its time.
      const due = (hours: number) => (type === "bulletin" ? { wasDueAt: at(hours) } : {});

      // Switched on in a draft while push worked; it stops working before the item is scheduled.
      await apply(scope, id, { type, liveAt: null, setting });
      expect((await apply(scope, id, { ...off, liveAt: at(24) })).push).toBe("none");
      for (const actorKind of ["user", "support"] as const) {
        const moved = await apply(scope, id, { ...off, liveAt: at(48), ...due(24), actorKind });
        expect(moved.push).toBe("none");
      }
      expect(await queued(scope, id)).toEqual([]);
      expect(await state()).toMatchObject({ on: true, outcome: null, message: null });

      // Push is on again: an edit that moves or sets it asks, and a notice or event is queued.
      const on = await apply(scope, id, { type, liveAt: at(72), ...due(48) });
      expect(on.push).toBe(type === "bulletin" ? "moves" : "queues");
      expect(await queued(scope, id)).toEqual(type === "bulletin" ? [] : ["push:scheduled"]);

      // Off again: what was waiting is withdrawn by the next edit.
      expect((await apply(scope, id, { ...off, liveAt: at(96), ...due(72) })).push).toBe("none");
      expect(await queued(scope, id)).toEqual(type === "bulletin" ? [] : ["push:stopped"]);
      expect(await state()).toMatchObject({ on: true, outcome: null, message: null });

      const live = await apply(scope, id, { ...off, liveAt: at(96), now: at(96) });
      expect(live.push).toBe("none");
      expect((await state())?.outcome).toBe("skipped");
      expect(await queued(scope, id)).not.toContain("push:scheduled");
    },
  );

  it("moves nothing for a published item whose push still waits", async () => {
    const scope = await h.newScope();
    const id = newId();
    await apply(scope, id, { setting: { email: false, push: PUSH_ON } });
    const made = await apply(scope, id, { wasLive: true, liveAt: at(24), pushEnabled: false });
    expect(made.push).toBe("none");
    expect(await queued(scope, id)).toEqual(["push:stopped"]);
  });

  it("stores a push switched on while it can't be sent as off, so nothing goes later", async () => {
    const scope = await h.newScope();
    const id = newId();
    const type = "bulletin" as const;
    await apply(scope, id, {
      type,
      liveAt: at(24),
      pushEnabled: false,
      setting: { email: false, push: PUSH_ON },
    });
    const stored = await h.inScope(scope, (tx) =>
      readAnnouncements(tx, scope, { type, itemIds: [id] }),
    );
    expect(stored.get(id)?.push).toMatchObject({ on: false, audience: "everyone" });
    // Its time comes, and by then push can be sent.
    const published = await apply(scope, id, {
      type,
      liveAt: at(24),
      wasDueAt: at(24),
      now: at(24),
      actorUserId: null,
    });
    expect(published.push).toBe("none");
    expect(await queued(scope, id)).toEqual([]);
  });

  it("keeps a push stored on through a save that doesn't name it while it can't be sent", async () => {
    const scope = await h.newScope();
    const id = newId();
    await apply(scope, id, { liveAt: at(24), setting: { email: false, push: PUSH_ON } });
    await apply(scope, id, { liveAt: at(24), pushEnabled: false, setting: { email: false } });
    expect((await read(scope, id))?.push).toMatchObject({ on: true, audience: "everyone" });
  });

  it("leaves push as it was for a request that doesn't name it", async () => {
    const scope = await h.newScope();
    const id = newId();
    await apply(scope, id, { liveAt: at(24), setting: { email: false, push: PUSH_ON } });
    const made = await apply(scope, id, {
      liveAt: at(24),
      setting: { email: true },
      actorUserId: newId(),
    });
    expect(made).toEqual({ email: "queues", push: "none" });
    expect((await read(scope, id))?.push).toMatchObject({ on: true, audience: "everyone" });
    expect(await queued(scope, id)).toEqual(["email:scheduled", "push:scheduled"]);
  });

  it("never pushes an item that was published before push had a setting", async () => {
    const scope = await h.newScope();
    const id = newId();
    await apply(scope, id, { setting: { email: false } });
    // As an item from before this change: only email remembers it.
    await h.directSql`
      delete from app.announcements where org_id = ${scope.orgId}::uuid and channel = 'push'
    `;
    await apply(scope, id, { wasLive: true, liveAt: null });
    expect((await read(scope, id))?.push).toMatchObject({ on: false, outcome: "skipped" });
    const made = await apply(scope, id, { setting: { email: false, push: PUSH_ON } });
    expect(made).toEqual({ email: "none", push: "none" });
    expect(await queued(scope, id)).toEqual([]);
  });

  it("starts push off for an unpublished item from before, and takes its switch", async () => {
    const scope = await h.newScope();
    const id = newId();
    await apply(scope, id, { liveAt: at(24), setting: { email: true } });
    expect((await read(scope, id))?.push).toMatchObject({ on: false, outcome: null });
    const made = await apply(scope, id, {
      liveAt: at(24),
      setting: { email: true, push: PUSH_ON },
    });
    expect(made).toEqual({ email: "none", push: "queues" });
  });

  it("refuses a bad push setting and writes nothing", async () => {
    const scope = await h.newScope();
    const id = newId();
    for (const push of [
      null,
      {},
      { on: "yes" },
      { on: true, audience: "contacts", ids: [] },
      { on: true, audience: "event_rsvps", ids: [newId()] },
      { on: true, audience: "members", ids: [] },
    ]) {
      await expect(
        apply(scope, id, { setting: { email: true, push: push as { on: unknown } } }),
      ).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(await read(scope, id)).toBeUndefined();
    expect(await queued(scope, id)).toEqual([]);
  });
});

// ---- The phones ----

type Phone = SavePushDeviceInput & { token: string };

const phone = (over: Partial<Phone> = {}): Phone => ({
  appKey: APP,
  platform: "ios",
  token: `token-${newId()}`,
  personId: null,
  mayAdd: true,
  now: NOW,
  ...over,
});

const save = (scope: Scope, input: SavePushDeviceInput) =>
  h.inScope(scope, (tx) => savePushDevice(tx, scope, input));

const remove = (scope: Scope, token: string, previousToken?: string) =>
  h.inScope(scope, (tx) =>
    removePushDevice(tx, scope, {
      appKey: APP,
      platform: "ios",
      token,
      ...(previousToken === undefined ? {} : { previousToken }),
    }),
  );

// The direct connection answers times as text.
const phones = async (scope: Scope) => {
  const rows = await h.directSql<
    {
      id: string;
      token: string;
      person_id: string | null;
      opted_in_at: string;
      last_seen_at: string;
    }[]
  >`
    select id::text as id, token, person_id::text as person_id, opted_in_at, last_seen_at
    from app.push_devices
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    order by token
  `;
  return rows.map((row) => ({
    ...row,
    opted_in_at: new Date(row.opted_in_at),
    last_seen_at: new Date(row.last_seen_at),
  }));
};

// Phones written straight to the table, as if saved earlier.
async function seed(scope: Scope, count: number, personId: string | null, optedIn = NOW) {
  await h.directSql`
    insert into app.push_devices
      (org_id, community_id, id, app_key, platform, token, person_id, opted_in_at, last_seen_at)
    select ${scope.orgId}::uuid, ${scope.communityId}::uuid, gen_random_uuid(), ${APP}, 'ios',
      'seed-' || gen_random_uuid(), ${personId}::uuid, ${optedIn.toISOString()}::timestamptz,
      ${optedIn.toISOString()}::timestamptz
    from generate_series(1, ${count})
  `;
}

// The second save starts while the first still holds its transaction.
async function together(scope: Scope, first: SavePushDeviceInput, second: SavePushDeviceInput) {
  let later!: ReturnType<typeof save>;
  const made = await h.inScope(scope, async (tx: AppTransaction) => {
    const result = await savePushDevice(tx, scope, first);
    later = save(scope, second);
    await new Promise((resolve) => setTimeout(resolve, 300));
    return result;
  });
  return [made, await later];
}

describe("a phone", () => {
  it("is saved by a yes, and a yes again only marks it as still in use", async () => {
    const scope = await h.newScope();
    const first = phone();
    expect(await save(scope, first)).toBe("saved");
    const [made] = await phones(scope);
    expect(await save(scope, { ...first, mayAdd: false, now: at(48) })).toBe("saved");
    const after = await phones(scope);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: made!.id, person_id: null });
    expect(after[0]!.opted_in_at).toEqual(NOW);
    expect(after[0]!.last_seen_at).toEqual(at(48));
  });

  it("needs the check when it isn't saved yet", async () => {
    const scope = await h.newScope();
    expect(await save(scope, phone({ mayAdd: false }))).toBe("check_required");
    expect(await save(scope, phone({ mayAdd: false, previousToken: "never-saved" }))).toBe(
      "check_required",
    );
    expect(await phones(scope)).toEqual([]);
  });

  it("is deleted by a no, and a first no saves nothing", async () => {
    const scope = await h.newScope();
    const saved = phone();
    const kept = phone();
    await save(scope, saved);
    await save(scope, kept);
    await remove(scope, saved.token);
    await remove(scope, "never-saved");
    expect((await phones(scope)).map((row) => row.token)).toEqual([kept.token]);
    // A no with the old token takes that row too.
    await remove(scope, "new-token", kept.token);
    expect(await phones(scope)).toEqual([]);
  });

  it("is deleted only in its own community and app", async () => {
    const scope = await h.newScope();
    const sibling = await h.newCommunityIn(scope.orgId);
    const saved = phone();
    await save(scope, saved);
    await save(sibling, saved);
    await save(scope, { ...saved, appKey: "other-app" });
    await remove(scope, saved.token);
    expect(await phones(scope)).toHaveLength(1);
    expect(await phones(sibling)).toHaveLength(1);
  });

  it("is linked while signed in, moved to who signs in next, and cleared signed out", async () => {
    const scope = await h.newScope();
    const saved = phone();
    const first = newId();
    const second = newId();
    for (const personId of [null, first, second, null]) {
      expect(await save(scope, { ...saved, personId })).toBe("saved");
      expect((await phones(scope))[0]!.person_id).toBe(personId);
    }
  });

  it("moves its row to a new token sent with the old one, without the check", async () => {
    const scope = await h.newScope();
    const old = phone();
    await save(scope, old);
    const [before] = await phones(scope);
    const moved = phone({ previousToken: old.token, mayAdd: false, now: at(1) });
    expect(await save(scope, moved)).toBe("saved");
    const after = await phones(scope);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: before!.id, token: moved.token });
    expect(after[0]!.opted_in_at).toEqual(NOW);
  });

  it("deletes the old row when the new token is already saved", async () => {
    const scope = await h.newScope();
    const old = phone();
    const fresh = phone();
    await save(scope, old);
    await save(scope, fresh);
    expect(await save(scope, { ...fresh, previousToken: old.token, mayAdd: false })).toBe("saved");
    expect((await phones(scope)).map((row) => row.token)).toEqual([fresh.token]);
  });

  it("refuses an eleventh phone for one person", async () => {
    const scope = await h.newScope();
    const personId = newId();
    await seed(scope, 10, personId);
    expect(await save(scope, phone({ personId }))).toBe("person_limit");
    expect(await phones(scope)).toHaveLength(10);
    // Signed out, it is just a phone.
    expect(await save(scope, phone())).toBe("saved");
  });

  it("never refuses a saved phone: linked to nobody when the person already has ten", async () => {
    const scope = await h.newScope();
    const personId = newId();
    const shared = phone({ personId: newId() });
    await save(scope, shared);
    await seed(scope, 10, personId);
    expect(await save(scope, { ...shared, personId, mayAdd: false, now: at(1) })).toBe("saved");
    const [row] = (await phones(scope)).filter((found) => found.token === shared.token);
    expect(row).toMatchObject({ person_id: null });
    expect(row!.last_seen_at).toEqual(at(1));
  });

  it("lets a person's own phones repeat and change token at the limit", async () => {
    const scope = await h.newScope();
    const personId = newId();
    const own = phone({ personId });
    await save(scope, own);
    await seed(scope, 9, personId);
    expect(await save(scope, own)).toBe("saved");
    expect(await save(scope, phone({ personId, previousToken: own.token }))).toBe("saved");
    expect((await phones(scope)).filter((row) => row.person_id === personId)).toHaveLength(10);
  });

  it("holds the limit of ten when two arrive together", async () => {
    const scope = await h.newScope();
    const personId = newId();
    await seed(scope, 9, personId);
    expect(await together(scope, phone({ personId }), phone({ personId }))).toEqual([
      "saved",
      "person_limit",
    ]);
    expect(await phones(scope)).toHaveLength(10);
  });

  it("takes 2,000 new phones a day in a community, and known ones still work", async () => {
    const scope = await h.newScope();
    const known = phone({ now: at(-48) });
    await save(scope, known);
    // Older than a day: not counted.
    await seed(scope, 5, null, at(-25));
    await seed(scope, 1_999, null, at(-1));
    expect(await together(scope, phone(), phone())).toEqual(["saved", "daily_limit"]);
    expect(await save(scope, known)).toBe("saved");
    expect(await save(scope, phone({ previousToken: known.token }))).toBe("saved");
    expect(await save(scope, phone({ mayAdd: false }))).toBe("check_required");
    expect(await phones(scope)).toHaveLength(2_006);
    const sibling = await h.newCommunityIn(scope.orgId);
    expect(await save(sibling, phone())).toBe("saved");
  });

  it("refuses a bad token, platform or app, naming none of it", async () => {
    const scope = await h.newScope();
    for (const bad of [
      { token: "" },
      { token: "a".repeat(1025) },
      { token: "has space" },
      { token: "nul\u0000byte" },
      { previousToken: "" },
      { platform: "windows" },
      { appKey: "" },
    ]) {
      const error = await save(scope, phone(bad)).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toMatchObject({ code: "invalid_input", message: "invalid_input" });
    }
    expect(await save(scope, phone({ token: "a".repeat(1024) }))).toBe("saved");
  });
});

// ---- Who is reached ----

const PAST = new Date(Date.now() - HOUR);

async function adult(tx: AppTransaction, email: string | null): Promise<string> {
  const made = await createPerson(tx, h.kms, KEY_ARN, {
    now: PAST,
    declaredAdult: true,
    householdId: null,
    dateOfBirth: null,
    givenName: "Synthetic",
    familyName: "Adult",
    email,
    phone: null,
    actorUserId: userId,
  });
  return made.personId;
}

const reached = (
  scope: Scope,
  choice: AudienceChoice,
  members?: AudienceMembers,
  personId?: string,
) =>
  h.inScope(scope, async (tx) => {
    const resolved = await resolveAudience(tx, scope, choice, members, personId);
    const rows = await tx<{ token: string }[]>`
      select a.token from (${pushAudienceQuery(tx, scope, resolved)}) a
    `;
    return rows.map((row) => row.token).sort();
  });

describe("a notification's audience", () => {
  it("is every phone for Everyone, and chosen active adults' phones otherwise", async () => {
    const scope = await h.newScope();
    const elsewhere = await h.newCommunityIn(scope.orgId);
    const people = await h.inScope(scope, async (tx) => {
      const listed = await adult(tx, "listed@mail.example.test");
      const unlisted = await adult(tx, null);
      const unsubscribed = await adult(tx, "stopped@mail.example.test");
      await tx`
        insert into app.email_unsubscribes
          (org_id, community_id, email_bidx, person_id, created_at, source)
        values (${scope.orgId}::uuid, ${scope.communityId}::uuid, null, ${unsubscribed}::uuid,
          ${PAST}, 'link')
      `;
      const inactive = await adult(tx, "inactive@mail.example.test");
      await setPersonStatus(tx, {
        personId: inactive,
        version: 1,
        status: "inactive",
        actorUserId: userId,
      });
      const deleted = await adult(tx, "deleted@mail.example.test");
      await hidePerson(tx, { personId: deleted, actorUserId: userId });
      const household = await createHousehold(tx, h.kms, KEY_ARN, {
        now: PAST,
        label: "Quillonwick family",
        actorUserId: userId,
      });
      const child = await createPerson(tx, h.kms, KEY_ARN, {
        now: PAST,
        declaredAdult: false,
        householdId: household.householdId,
        dateOfBirth: `${new Date().getUTCFullYear() - 8}-01-01`,
        givenName: "Synthetic",
        familyName: "Child",
        email: null,
        phone: null,
        actorUserId: userId,
      });
      expect(child.isMinor).toBe(true);
      return { listed, unlisted, unsubscribed, inactive, deleted, child: child.personId };
    });
    for (const [name, personId] of Object.entries(people)) {
      await save(scope, phone({ token: name, personId }));
    }
    await save(scope, phone({ token: "signed-out" }));
    await save(elsewhere, phone({ token: "elsewhere" }));

    const all = [...Object.keys(people), "signed-out"].sort();
    expect(await reached(scope, { audience: "everyone", ids: [] })).toEqual(all);
    expect(await h.inScope(scope, (tx) => countPushAudience(tx, scope))).toEqual({ phones: 7 });

    const chosen: AudienceChoice = { audience: "contacts", ids: Object.values(people) };
    expect(await reached(scope, chosen)).toEqual(["listed", "unlisted", "unsubscribed"]);
    expect(await reached(scope, chosen, undefined, people.listed)).toEqual(["listed"]);
    expect(await reached(scope, chosen, undefined, people.child)).toEqual([]);
    expect(await h.inScope(scope, (tx) => countPushAudience(tx, scope, chosen))).toEqual({
      phones: 3,
    });

    // The groups module leaves an archived group out of its answer.
    const active: Record<string, string[]> = { [newId()]: [people.listed, people.child] };
    const archived = newId();
    const members: AudienceMembers = {
      groupMemberIds: async (_tx, _scope, { groupIds }) =>
        (groupIds ?? Object.keys(active)).flatMap((id) => active[id] ?? []),
      rsvpPersonIds: async () => [],
      eventExists: async () => false,
      activeMemberIds: async () => [],
    };
    expect(await reached(scope, { audience: "all_groups", ids: [] }, members)).toEqual(["listed"]);
    expect(await reached(scope, { audience: "groups", ids: [archived] }, members)).toEqual([]);
    expect(await reached(scope, { audience: "contacts", ids: [] })).toEqual([]);
  });
});
