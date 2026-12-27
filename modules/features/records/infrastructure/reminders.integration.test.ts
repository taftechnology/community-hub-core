import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations } from "@community-hub/db";

import {
  connect,
  inScope,
  makeScope,
  type AppSql,
  type Direct,
  type Scope,
} from "../test/fixtures/support.js";
import { createRecordIn, updateRecordIn } from "./records.js";
import { claimReminderIn, finishReminderIn } from "./reminders.js";

const NOW = new Date("2027-03-10T01:00:00Z");
const TODAY = "2027-03-10";
const ACTOR = randomUUID();
const fields = {
  title: "Building insurance",
  dueDate: "2027-03-12",
  notifyBeforeDays: 5,
  autoRenewal: true,
  state: "open" as const,
};

let direct: Direct;
let app: AppSql;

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

async function create(scope: Scope, over: Partial<typeof fields> = {}): Promise<string> {
  const { id } = await inScope(app, scope, (tx) =>
    createRecordIn(tx, { actorUserId: ACTOR, now: NOW, fields: { ...fields, ...over } }),
  );
  return id;
}

const claim = (scope: Scope, now = NOW, today = TODAY) =>
  inScope(app, scope, (tx) => claimReminderIn(tx, { now, today }));
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

describe("claimReminderIn", () => {
  it("takes a record once, and again only 15 minutes on, five times in all", async () => {
    const scope = await makeScope(direct);
    const id = await create(scope);
    expect(await claim(scope)).toEqual({
      id,
      title: fields.title,
      dueDate: fields.dueDate,
      autoRenewal: true,
      attempts: 1,
      nextAt: later(15),
    });
    expect(await claim(scope, later(14))).toBeNull();
    for (const [index, minutes] of [15, 30, 45, 60].entries()) {
      expect((await claim(scope, later(minutes)))?.attempts).toBe(index + 2);
    }
    expect(await claim(scope, later(75))).toBeNull();
  });

  it("takes nothing before the reminder day, after the due date, closed or already sent", async () => {
    const scope = await makeScope(direct);
    await create(scope, { dueDate: "2027-03-16" });
    await create(scope, { dueDate: "2027-03-09" });
    await create(scope, { state: "completed" as never });
    const sent = await create(scope);
    await direct`update app.records set reminded_at = now() where id = ${sent}`;
    expect(await claim(scope)).toBeNull();
    // The reminder day itself and the due date itself count.
    expect(await claim(scope, NOW, "2027-03-11")).not.toBeNull();
    expect(await claim(scope, NOW, "2027-03-09")).not.toBeNull();
  });

  it("names the community, and another community's records are not taken", async () => {
    const mine = await makeScope(direct);
    const other = await makeScope(direct, mine.orgId);
    await create(other);
    expect(await claim(mine)).toBeNull();
  });
});

describe("finishReminderIn", () => {
  const finish = (scope: Scope, claimed: NonNullable<Awaited<ReturnType<typeof claim>>>) =>
    inScope(app, scope, (tx) => finishReminderIn(tx, { claim: claimed, now: NOW }));

  it("marks the record sent, so it is not taken again", async () => {
    const scope = await makeScope(direct);
    await create(scope);
    await finish(scope, (await claim(scope))!);
    expect(await claim(scope, later(30))).toBeNull();
  });

  it("does not mark a record whose date changed while the email was going", async () => {
    const scope = await makeScope(direct);
    const id = await create(scope);
    const claimed = (await claim(scope))!;
    await inScope(app, scope, (tx) =>
      updateRecordIn(tx, {
        actorUserId: ACTOR,
        id,
        version: 1,
        fields: { ...fields, dueDate: "2027-03-13" },
        now: NOW,
      }),
    );
    await finish(scope, claimed);
    expect(await claim(scope)).toMatchObject({ dueDate: "2027-03-13", attempts: 1 });
  });
});
