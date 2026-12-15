import { createHmac, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations } from "@community-hub/db";

import { FormsError } from "../domain/error.js";
import {
  childInput,
  connect,
  createFakeSealer,
  makeScope,
  manualClock,
  publishedForm,
  repositories,
  submit,
  type AppSql,
  type Direct,
} from "../test/fixtures/support.js";
import { createFormsRateLimiter, FORMS_LIMITS } from "./rate-limit.js";

const NOW = new Date("2026-12-15T09:00:30Z");
const ADDRESS = "203.0.113.77";

let direct: Direct;
let app: AppSql;
const clock = manualClock(NOW);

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

/** A keyed hash made at run time: the key is never a literal. */
function hashOf(value: string, key = Buffer.alloc(32, 7)): Uint8Array {
  return new Uint8Array(createHmac("sha256", key).update(value).digest());
}

async function rowsOf(orgId: string): Promise<{ scope: string; count: number }[]> {
  return direct<{ scope: string; count: number }[]>`
    select scope, count from app.public_rate_limits where org_id = ${orgId}::uuid order by scope, window_start
  `;
}

describe("forms rate limiter", () => {
  it("pin 39: the eleventh submit in a minute is refused, the first of the next minute passes, old rows are pruned", async () => {
    const scope = await makeScope(direct);
    const limiter = createFormsRateLimiter({ sql: app, now: clock.now });
    clock.set(NOW);
    const key = hashOf(`${scope.communityId}\0${ADDRESS}`);
    const answers: boolean[] = [];
    for (let i = 0; i < 11; i += 1) {
      answers.push(await limiter.hit(scope, FORMS_LIMITS.submit, key));
    }
    expect(answers.slice(0, 10).every(Boolean)).toBe(true);
    expect(answers[10]).toBe(false);
    clock.set(new Date(NOW.getTime() + 60_000));
    expect(await limiter.hit(scope, FORMS_LIMITS.submit, key)).toBe(true);
    expect(await rowsOf(scope.orgId)).toHaveLength(2);
    // Three minutes on, both earlier windows are older than two windows and are deleted in the same transaction.
    clock.set(new Date(NOW.getTime() + 3 * 60_000));
    expect(await limiter.hit(scope, FORMS_LIMITS.submit, key)).toBe(true);
    const left = await rowsOf(scope.orgId);
    expect(left).toHaveLength(1);
    expect(left[0]?.count).toBe(1);
  });

  it("pin 72: the confirmation limit is 3 per hour per recipient hash, and a read is 60 a minute", async () => {
    const scope = await makeScope(direct);
    const limiter = createFormsRateLimiter({ sql: app, now: clock.now });
    clock.set(NOW);
    const one = hashOf("recipient.one@example.org");
    const two = hashOf("recipient.two@example.org");
    const results: boolean[] = [];
    for (let i = 0; i < 4; i += 1) {
      results.push(await limiter.hit(scope, FORMS_LIMITS.confirm, one));
    }
    expect(results).toEqual([true, true, true, false]);
    expect(await limiter.hit(scope, FORMS_LIMITS.confirm, two)).toBe(true);
    // Inside the same hour it stays refused; the next hour it passes.
    clock.set(new Date(NOW.getTime() + 30 * 60_000));
    expect(await limiter.hit(scope, FORMS_LIMITS.confirm, one)).toBe(false);
    clock.set(new Date(NOW.getTime() + 60 * 60_000));
    expect(await limiter.hit(scope, FORMS_LIMITS.confirm, one)).toBe(true);
    clock.set(NOW);
    const read = hashOf("reader");
    let allowed = 0;
    for (let i = 0; i < 61; i += 1) {
      if (await limiter.hit(scope, FORMS_LIMITS.read, read)) {
        allowed += 1;
      }
    }
    expect(allowed).toBe(60);
  });

  it("pin 40: only the 32-byte keyed hash is stored, and a child's two index columns are null", async () => {
    const scope = await makeScope(direct);
    const limiter = createFormsRateLimiter({ sql: app, now: clock.now });
    clock.set(NOW);
    const key = hashOf(`${scope.communityId}\0${ADDRESS}`);
    await limiter.hit(scope, FORMS_LIMITS.submit, key);
    const rows = await direct<{ row: Record<string, unknown>; hash: Uint8Array }[]>`
      select to_jsonb(r) as row, key_hash as hash from app.public_rate_limits r where org_id = ${scope.orgId}::uuid
    `;
    expect(rows).toHaveLength(1);
    expect(new Uint8Array(rows[0]!.hash)).toEqual(key);
    expect(rows[0]!.hash.length).toBe(32);
    const text = JSON.stringify(rows[0]!.row);
    expect(text).not.toContain(ADDRESS);
    expect(text).not.toContain(Buffer.from(ADDRESS).toString("hex"));
    // An address-length value is refused, so no unkeyed or raw value can be stored.
    const refusal = await limiter
      .hit(scope, FORMS_LIMITS.submit, new TextEncoder().encode(ADDRESS))
      .then(
        () => "stored",
        (error: unknown) => (error instanceof FormsError ? error.code : "other"),
      );
    expect(refusal).toBe("invalid_input");
    expect(await rowsOf(scope.orgId)).toHaveLength(1);

    const repos = repositories(app, clock);
    const form = await publishedForm(repos.forms, scope, "Kids", randomUUID());
    await submit(app, createFakeSealer(), repos.subs, scope, childInput(form, randomUUID()));
    const child = await direct<
      { e: Uint8Array | null; p: Uint8Array | null; person: string | null }[]
    >`
      select submitter_email_bidx as e, submitter_phone_bidx as p, person_id as person
      from app.form_submissions where org_id = ${scope.orgId}::uuid
    `;
    expect(child).toHaveLength(1);
    expect([child[0]!.e, child[0]!.p, child[0]!.person]).toEqual([null, null, null]);
  });

  it("refuses a malformed rule or key hash", async () => {
    const scope = await makeScope(direct);
    const limiter = createFormsRateLimiter({ sql: app, now: clock.now });
    const bad = (rule: { name: string; windowSeconds: number; limit: number }) =>
      limiter.hit(scope, rule, hashOf("x")).then(
        () => "ok",
        (error: unknown) => (error instanceof FormsError ? error.code : "other"),
      );
    expect(await bad({ name: "x", windowSeconds: 0, limit: 1 })).toBe("invalid_input");
    expect(await bad({ name: "x", windowSeconds: 60, limit: 0 })).toBe("invalid_input");
  });
});
