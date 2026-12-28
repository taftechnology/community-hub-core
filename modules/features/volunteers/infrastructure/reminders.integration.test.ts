import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, type AppTransaction } from "@community-hub/db";

import { addDays, parseCheck, parseVolunteer } from "../domain/volunteer.js";
import {
  adult,
  connect,
  createFakeSealer,
  inScope,
  makeScope,
  setHidden,
  type AppSql,
  type Direct,
  type Scope,
} from "../test/fixtures/support.js";
import { claimRemindersIn, finishRemindersIn } from "./reminders.js";
import { addCheckIn, createVolunteerIn, setVolunteerStatusIn } from "./volunteers.js";

const ZONE = "Australia/Sydney";
// 10 March 2027, 12:00 in Sydney.
const NOW = new Date("2027-03-10T01:00:00Z");
const TODAY = "2027-03-10";
const ACTOR = randomUUID();

let direct: Direct;
let app: AppSql;
const sealer = createFakeSealer();
const deps = { sealer };

beforeAll(async () => {
  const connection = connect();
  direct = connection.direct;
  app = connection.app;
  await applyProductMigrations(direct);
});

afterAll(async () => {
  await app.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

const run = <T>(scope: Scope, work: (tx: AppTransaction) => Promise<T>) =>
  inScope(app, scope, work);

async function addCheck(scope: Scope, volunteerId: string, over: Record<string, unknown> = {}) {
  const check = parseCheck(
    {
      kind: "blue_card",
      state: "QLD",
      number: "123456/1",
      result: "cleared",
      checkedOn: "2027-03-01",
      expiresOn: addDays(TODAY, 10),
      confirmed: true,
      ...over,
    },
    TODAY,
  );
  return (
    await run(scope, (tx) =>
      addCheckIn(tx, deps, { actorUserId: ACTOR, volunteerId, check, now: NOW }),
    )
  ).id;
}

async function approved(
  scope: Scope,
  over: Record<string, unknown> = {},
  worksWithChildren = true,
) {
  const personId = await adult(direct, scope, sealer);
  const fields = parseVolunteer(
    {
      birthDate: "1990-05-01",
      ministryAreas: ["hospitality"],
      roleTitle: "Morning tea",
      worksWithChildren,
    },
    TODAY,
  );
  const { id } = await run(scope, (tx) =>
    createVolunteerIn(tx, deps, { actorUserId: ACTOR, now: NOW, personId, fields }),
  );
  const checkId = await addCheck(scope, id, { expiresOn: "2030-01-01", ...over });
  await status(scope, id, "approved");
  return { id, personId, checkId };
}

const status = (scope: Scope, id: string, value: "approved" | "archived") =>
  run(scope, (tx) =>
    setVolunteerStatusIn(tx, {
      actorUserId: ACTOR,
      id,
      status: value,
      // The day the check was made, so that a clearance that ran out later still approves.
      today: "2027-03-01",
      now: NOW,
    }),
  );

const at = (days: number, minutes = 0) =>
  new Date(NOW.getTime() + days * 86_400_000 + minutes * 60_000);

const claim = (scope: Scope, days = 0, minutes = 0) =>
  run(scope, (tx) =>
    claimRemindersIn(tx, {
      now: at(days, minutes),
      today: addDays(TODAY, days),
      timeZone: ZONE,
    }),
  );
const finish = (scope: Scope, claims: Awaited<ReturnType<typeof claim>>, days = 0) =>
  run(scope, (tx) => finishRemindersIn(tx, { claims, now: at(days) }));
const stages = async (scope: Scope, days = 0, minutes = 0) =>
  (await claim(scope, days, minutes)).map((c) => `${c.checkId}:${c.stage}`).sort();

describe("the reminder claim", () => {
  it("claims every check due that day at once, with 30 days left and not 31", async () => {
    const scope = await makeScope(direct);
    const soon = await approved(scope, { expiresOn: addDays(TODAY, 30) });
    const out = await approved(scope, { expiresOn: addDays(TODAY, -1) });
    const lastDay = await approved(scope, { expiresOn: TODAY });
    await approved(scope, { expiresOn: addDays(TODAY, 31) });
    expect(await stages(scope)).toEqual(
      [`${soon.checkId}:soon`, `${out.checkId}:expired`, `${lastDay.checkId}:soon`].sort(),
    );
  });

  it("sends each of the two stages once", async () => {
    const scope = await makeScope(direct);
    const volunteer = await approved(scope, { expiresOn: addDays(TODAY, 10) });
    const first = await claim(scope);
    expect(first).toHaveLength(1);
    await finish(scope, first);
    expect(await stages(scope, 1)).toEqual([]);
    expect(await stages(scope, 10)).toEqual([]);
    const second = await claim(scope, 11);
    expect(second.map((c) => [c.checkId, c.stage, c.attempts])).toEqual([
      [volunteer.checkId, "expired", 1],
    ]);
    await finish(scope, second, 11);
    expect(await stages(scope, 12)).toEqual([]);
  });

  it("tries again after 15 minutes and gives up after five attempts", async () => {
    const scope = await makeScope(direct);
    await approved(scope, { expiresOn: addDays(TODAY, 10) });
    expect(await claim(scope)).toHaveLength(1);
    expect(await claim(scope, 0, 14)).toHaveLength(0);
    for (const minutes of [15, 30, 45, 60]) {
      expect(await claim(scope, 0, minutes), String(minutes)).toHaveLength(1);
    }
    expect(await claim(scope, 0, 75)).toHaveLength(0);
    expect(await claim(scope, 1)).toHaveLength(0);
    // Once it has run out, the other email has its own five attempts.
    const expired = await claim(scope, 11);
    expect(expired.map((c) => [c.stage, c.attempts])).toEqual([["expired", 1]]);
    for (const minutes of [15, 30, 45, 60]) {
      expect(await claim(scope, 11, minutes), String(minutes)).toHaveLength(1);
    }
    expect(await claim(scope, 11, 75)).toHaveLength(0);
  });

  it("marks only the claim it made", async () => {
    const scope = await makeScope(direct);
    await approved(scope, { expiresOn: addDays(TODAY, 10) });
    const stale = await claim(scope);
    const fresh = await claim(scope, 0, 15);
    await finish(scope, stale);
    expect(await claim(scope, 0, 30)).toHaveLength(1);
    expect(fresh).toHaveLength(1);
  });

  it("follows the standing check: a newer clearance ends the older one's email", async () => {
    const scope = await makeScope(direct);
    const volunteer = await approved(scope, { expiresOn: addDays(TODAY, 10) });
    await addCheck(scope, volunteer.id, { expiresOn: "2030-01-01", checkedOn: "2027-03-09" });
    expect(await stages(scope)).toEqual([]);
    expect(await stages(scope, 11)).toEqual([]);
  });

  it("says nothing for a clearance a later refusal ended", async () => {
    const scope = await makeScope(direct);
    const volunteer = await approved(scope, { expiresOn: addDays(TODAY, 10) });
    await addCheck(scope, volunteer.id, {
      result: "not_cleared",
      expiresOn: null,
      checkedOn: "2027-03-09",
    });
    expect(await stages(scope)).toEqual([]);
  });

  it("is only for approved volunteers who work with children and have a visible contact", async () => {
    const scope = await makeScope(direct);
    const archived = await approved(scope, { expiresOn: addDays(TODAY, 10) });
    await status(scope, archived.id, "archived");
    await approved(scope, { expiresOn: addDays(TODAY, 10) }, false);
    const hidden = await approved(scope, { expiresOn: addDays(TODAY, 10) });
    await setHidden(direct, hidden.personId, true);
    expect(await stages(scope)).toEqual([]);
    await setHidden(direct, hidden.personId, false);
    expect(await stages(scope)).toEqual([`${hidden.checkId}:soon`]);
  });

  it("keeps to its own community on a connection that bypasses row security", async () => {
    const scope = await makeScope(direct);
    const other = await makeScope(direct, scope.orgId);
    await approved(other, { expiresOn: addDays(TODAY, 10) });
    const mine = await direct.begin(async (tx) => {
      await tx`select set_config('app.org_id', ${scope.orgId}, true), set_config('app.community_id', ${scope.communityId}, true)`;
      return claimRemindersIn(tx as unknown as AppTransaction, {
        now: NOW,
        today: TODAY,
        timeZone: ZONE,
      });
    });
    expect(mine).toEqual([]);
  });
});
