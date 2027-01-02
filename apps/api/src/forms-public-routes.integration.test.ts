import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { publicFormSchema, formSubmitResponse } from "@community-hub/contracts/forms";
import type { KmsPort } from "@community-hub/crypto";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { FilesError, fileKey, type FilesService } from "@community-hub/files";
import {
  CLAIM_SQL,
  createEnquiriesRepository,
  createFormsRepository,
  type FormDefinition,
  readSubmissionKeyIn,
  SEAL_LABELS,
  STEP11_TIMEOUT_SQL,
} from "@community-hub/forms";
import { suspendCommunity } from "@community-hub/tenancy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DeadlineExceeded } from "./deadline.js";

import {
  CLOCK,
  IP_SENTINEL,
  ORIGIN,
  OTHER_ORIGIN,
  TODAY,
  createHarness,
  type Answer,
  type AppSql,
  type Harness,
  type PlatformSql,
  pdfBytes,
  type TwoFileForm,
  type World,
} from "./test-support/forms-public-harness.js";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);
const PORT = 18641;

type Runtime = { productOnlyUrl: string; passwords: { app: string; platform: string } };
const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
const roleUrl = (role: "app" | "platform") =>
  `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;

const kmsCalls = { decrypt: 0, generateDataKey: 0 };

/** A local KMS that counts its calls, so a test can say how many Decrypts a request made. */
function countingKms(base: KmsPort): KmsPort {
  return {
    generateDataKey: (keyId, context) => {
      kmsCalls.generateDataKey += 1;
      return base.generateDataKey(keyId, context);
    },
    decrypt: (keyId, blob, context) => {
      kmsCalls.decrypt += 1;
      return base.decrypt(keyId, blob, context);
    },
  };
}

function json<T>(answer: Answer): T {
  return JSON.parse(answer.text) as T;
}

function addDays(day: string, days: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function yearsBefore(day: string, years: number, extraDays = 0): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return addDays(new Date(Date.UTC(y - years, m - 1, d)).toISOString().slice(0, 10), extraDays);
}

describe("public forms routes real-database integration", { timeout: 120_000 }, () => {
  let app: AppSql;
  let platform: PlatformSql;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let h: Harness;
  let world: World;

  beforeAll(async () => {
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    await applyProductMigrations(direct);
    app = createPlaintextAppSql(roleUrl("app")) as unknown as AppSql;
    platform = createPlaintextPlatformSql(roleUrl("platform")) as unknown as PlatformSql;
    h = createHarness({ app, platform, kms: countingKms(createLocalKmsPort()), port: PORT });
    await h.start();
    world = await h.newWorld("main");
  });

  afterAll(async () => {
    await h?.stop();
    await app?.end({ timeout: 1 });
    await platform?.end({ timeout: 1 });
    await direct?.end({ timeout: 1 });
  });

  const rowsOf = async (w: World) => ({
    submissions: await h.count(w.scope, "form_submissions"),
    limiter: await h.count(w.scope, "public_rate_limits"),
    persons: await h.count(w.scope, "persons"),
  });

  const resetAll = () => {
    h.resetCounters();
    kmsCalls.decrypt = 0;
    kmsCalls.generateDataKey = 0;
  };

  const reset = () => {
    resetAll();
    h.state.turnstile = "passed";
    h.state.limiterKey = new Uint8Array(32).fill(9);
    h.state.turnstileSecret = "synthetic-secret-value";
    h.state.offsetMs = 0;
    h.state.contact = () => Promise.resolve();
    h.state.mail = () => Promise.resolve();
    h.state.withDeadline = undefined;
    h.state.afterReplayCheck = undefined;
    h.state.afterFilesChecked = undefined;
  };

  async function aWorld(label: string, options: Parameters<Harness["newWorld"]>[1] = {}) {
    return h.newWorld(label, options);
  }

  it("serves only the allow-listed public schema and never a classification, mapping, date kind or setting (pin 12)", async () => {
    reset();
    const answer = await h.get(world.scope.communityId, world.slug);
    expect(answer.status).toBe(200);
    const parsed = publicFormSchema.safeParse(json(answer));
    expect(parsed.success).toBe(true);
    const body = json<Record<string, unknown>>(answer);
    expect(Object.keys(body).sort()).toEqual([
      "asks_under_18",
      "confirmation_message",
      "fields",
      "form",
      "schema_version",
      "version",
    ]);
    for (const banned of [
      "classification",
      "mapping",
      "dateKind",
      "confirmationFieldKey",
      "saveContacts",
      "recipients",
      "status",
      "origins",
    ]) {
      expect(answer.text).not.toContain(banned);
    }
    // The restricted field is a field like any other to a visitor: its class is not on the wire.
    expect(answer.text).toContain(world.keys.secret);
    expect(answer.text).not.toContain("restricted");
  });

  it("answers the 201 and the schema read with no-store (pin 113)", async () => {
    reset();
    const read = await h.get(world.scope.communityId, world.slug);
    expect(read.headers.get("cache-control")).toBe("no-store");
    const created = await h.post(h.body(world));
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("no-store");
    expect(formSubmitResponse.safeParse(json(created)).success).toBe(true);
  });

  it("leaves nothing written or counted by a later step after each refusal (pin 28)", async () => {
    reset();
    const w = await aWorld("order");
    const refusals: { name: string; run: () => Promise<Answer>; status: number }[] = [
      {
        name: "wrong media type",
        run: () => h.post(null, { "content-type": "text/plain" }, "x"),
        status: 415,
      },
      { name: "unparseable body", run: () => h.post(null, {}, "{not json"), status: 400 },
      {
        name: "unknown body key",
        run: () => h.post({ ...h.body(w), extra: true }),
        status: 400,
      },
      {
        name: "no client address",
        run: () => h.post(h.body(w), { "x-community-hub-client-ip": "" }),
        status: 503,
      },
      {
        name: "malformed origin",
        run: () => h.post(h.body(w), { origin: "not an origin" }),
        status: 404,
      },
    ];
    for (const refusal of refusals) {
      const answer = await refusal.run();
      expect(answer.status, refusal.name).toBe(refusal.status);
      expect(await rowsOf(w), refusal.name).toEqual({ submissions: 0, limiter: 0, persons: 0 });
    }
    expect(h.calls.turnstile).toBe(0);
    h.state.turnstile = "failed";
    expect((await h.post(h.body(w))).status).toBe(403);
    h.state.turnstile = "unavailable";
    expect((await h.post(h.body(w))).status).toBe(503);
    h.state.turnstile = "passed";
    expect(await rowsOf(w)).toEqual({ submissions: 0, limiter: 0, persons: 0 });
    // After the limiter and before the insert: a stale version and an invalid answer write nothing.
    expect((await h.post(h.body(w, { version: w.version + 7 }))).status).toBe(409);
    expect((await h.post(h.body(w, {}, { [w.keys.name]: { first: "", last: "" } }))).status).toBe(
      422,
    );
    const after = await rowsOf(w);
    expect(after.submissions).toBe(0);
    expect(after.persons).toBe(0);
    expect(after.limiter).toBe(1);
  });

  it("fails closed with 503, no Turnstile call and nothing counted when the Turnstile secret is absent (pin 29)", async () => {
    reset();
    const w = await aWorld("noturn");
    h.state.turnstileSecret = undefined;
    const answer = await h.post(h.body(w));
    expect(answer.status).toBe(503);
    expect(json(answer)).toEqual({ error: "unavailable" });
    expect(h.calls.turnstile).toBe(0);
    expect(await rowsOf(w)).toEqual({ submissions: 0, limiter: 0, persons: 0 });
  });

  it("fails closed with 503, no Turnstile call and no unkeyed bucket when the limiter key is absent or short (pin 30)", async () => {
    reset();
    const w = await aWorld("nokey");
    for (const key of [undefined, new Uint8Array(31).fill(9)]) {
      h.state.limiterKey = key;
      const answer = await h.post(h.body(w));
      expect(answer.status).toBe(503);
      expect(json(answer)).toEqual({ error: "unavailable" });
      const read = await h.get(w.scope.communityId, w.slug);
      expect(read.status).toBe(503);
    }
    expect(h.calls.turnstile).toBe(0);
    expect(await rowsOf(w)).toEqual({ submissions: 0, limiter: 0, persons: 0 });
  });

  it("accepts no submit or read for a suspended community (pin 33)", async () => {
    reset();
    const w = await aWorld("susp");
    const suspended = await suspendCommunity(platform as never, {
      communityId: w.scope.communityId,
      reason: "other",
      operatorUserId: newId(),
      now: CLOCK,
    });
    expect(suspended.ok).toBe(true);
    const answer = await h.post(h.body(w));
    expect(answer.status).toBe(404);
    expect((await h.get(w.scope.communityId, w.slug)).status).toBe(404);
    expect((await rowsOf(w)).submissions).toBe(0);
  });

  it("accepts no submit for a billing read-only community (pin 34)", async () => {
    reset();
    const w = await aWorld("ro", { billing: "read_only" });
    expect((await h.post(h.body(w))).status).toBe(404);
    expect((await rowsOf(w)).submissions).toBe(0);
  });

  it("accepts no submit or read for a community without module.forms (pin 35)", async () => {
    reset();
    const w = await aWorld("unent", { entitled: false });
    expect((await h.post(h.body(w))).status).toBe(404);
    expect((await h.get(w.scope.communityId, w.slug)).status).toBe(404);
    expect((await rowsOf(w)).submissions).toBe(0);
  });

  it("neither reads nor accepts a draft, inactive, archived or unpublished form (pin 36)", async () => {
    reset();
    const w = await aWorld("stages");
    const stages = ["draft", "inactive", "archived"] as const;
    for (const stage of stages) {
      const made = await h.addForm(w.scope, w.keys, `Stage ${stage}`, stage);
      const answer = await h.post(h.body(w, { form: made.slug, version: made.version }));
      expect(answer.status, stage).toBe(404);
      expect((await h.get(w.scope.communityId, made.slug)).status, stage).toBe(404);
    }
    // Active, with no published version: a draft whose status was forced to active.
    const draft = await h.addForm(w.scope, w.keys, "Forced active", "draft");
    await direct`update app.forms set status = 'active' where id = ${draft.formId}::uuid`;
    expect((await h.post(h.body(w, { form: draft.slug, version: 1 }))).status).toBe(404);
    expect((await h.get(w.scope.communityId, draft.slug)).status).toBe(404);
    expect((await rowsOf(w)).submissions).toBe(0);
  });

  it("writes nothing for a present Origin that is not a website address and allows an absent one (pin 37)", async () => {
    reset();
    const w = await aWorld("origin");
    const refused = await h.post(h.body(w), { origin: OTHER_ORIGIN });
    expect(refused.status).toBe(404);
    expect(refused.headers.get("access-control-allow-origin")).toBeNull();
    expect(await rowsOf(w)).toMatchObject({ submissions: 0, persons: 0 });
    const absent = await h.post(h.body(w));
    expect(absent.status).toBe(201);
    expect(absent.headers.get("access-control-allow-origin")).toBeNull();
    expect((await rowsOf(w)).submissions).toBe(1);
  });

  it("sends CORS headers only for an allowed origin, never credentials, and a preflight only on the two public paths (pin 38)", async () => {
    reset();
    const w = await aWorld("cors");
    const allowed = await h.post(h.body(w), { origin: ORIGIN });
    expect(allowed.status).toBe(201);
    expect(allowed.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(allowed.headers.get("access-control-allow-credentials")).toBeNull();
    const read = await h.get(w.scope.communityId, w.slug, { origin: ORIGIN });
    expect(read.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(read.headers.get("access-control-allow-credentials")).toBeNull();
    for (const refused of [
      await h.post(h.body(w), { origin: OTHER_ORIGIN }),
      await h.get(w.scope.communityId, w.slug, { origin: OTHER_ORIGIN }),
    ]) {
      expect(refused.status).toBe(404);
      expect(refused.headers.get("access-control-allow-origin")).toBeNull();
    }
    const preflight = await h.preflight("/v1/public/forms/submissions", ORIGIN);
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(preflight.headers.get("access-control-allow-credentials")).toBeNull();
    const other = await h.preflight("/v1/public/giving/checkouts", ORIGIN);
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("limits a submit to 10 a minute per address and community and prunes old window rows (pin 39)", async () => {
    reset();
    const w = await aWorld("limit");
    for (let i = 0; i < 10; i += 1) {
      expect((await h.post(h.body(w))).status, `submit ${i + 1}`).toBe(201);
    }
    const eleventh = await h.post(h.body(w));
    expect(eleventh.status).toBe(429);
    expect(json(eleventh)).toEqual({ error: "rate_limited" });
    expect(eleventh.headers.get("retry-after")).toBe("60");
    expect(h.calls.turnstile).toBe(11);
    // The first request of the next minute passes.
    h.state.offsetMs = 60_000;
    expect((await h.post(h.body(w))).status).toBe(201);
    // Four minutes on, every window older than two windows is gone in the same transaction.
    h.state.offsetMs = 240_000;
    expect((await h.post(h.body(w))).status).toBe(201);
    expect((await rowsOf(w)).limiter).toBe(1);
  });

  it("stores no client address, only a 32-byte keyed hash, and no contact index for a child (pin 40)", async () => {
    reset();
    const w = await aWorld("addr");
    expect((await h.post(h.body(w, { under_18: true }), { origin: ORIGIN })).status).toBe(201);
    expect((await h.post(h.body(w))).status).toBe(201);
    const hex = Buffer.from(IP_SENTINEL).toString("hex");
    const tables = await withAppTransaction(app as never, w.scope, async (tx) => {
      const names = await tx<{ t: string }[]>`
        select table_name as t from information_schema.tables where table_schema = 'app'
      `;
      const found: string[] = [];
      for (const { t } of names) {
        const rows = await tx.unsafe<{ n: string }[]>(
          `select count(*)::text as n from app.${t} x
           where to_jsonb(x)::text like '%${IP_SENTINEL}%' or to_jsonb(x)::text like '%${hex}%'`,
        );
        if (Number(rows[0]?.n ?? "0") > 0) {
          found.push(t);
        }
      }
      return found;
    });
    expect(tables).toEqual([]);
    const limiter = await withAppTransaction(
      app as never,
      w.scope,
      (tx) => tx<{ n: number }[]>`select octet_length(key_hash) as n from app.public_rate_limits`,
    );
    expect(limiter.length).toBeGreaterThan(0);
    expect(limiter.every((r) => r.n === 32)).toBe(true);
    const rows = await h.submissionRows(w.scope);
    const child = rows.find((r) => r.is_minor);
    expect(child?.submitter_email_bidx).toBeNull();
    expect(child?.submitter_phone_bidx).toBeNull();
    expect((await h.post(h.body(w), { "x-community-hub-client-ip": "" })).status).toBe(503);
  });

  it("refuses an unknown answer key with 422 and saves nothing (pin 42)", async () => {
    reset();
    const w = await aWorld("unknownkey");
    const stray = newId();
    const answer = await h.post(h.body(w, {}, { [stray]: "StraySentinelValue" }));
    expect(answer.status).toBe(422);
    expect(json<{ error: string }>(answer).error).toBe("invalid_answers");
    expect(answer.text).not.toContain("StraySentinelValue");
    expect((await rowsOf(w)).submissions).toBe(0);
  });

  it("enforces required, type and option rules and names keys, never values, in the 422 (pin 43)", async () => {
    reset();
    const w = await aWorld("rules");
    const missing = await h.post({ ...h.body(w), answers: {} });
    expect(missing.status).toBe(422);
    expect(json<{ fields: string[] }>(missing).fields).toEqual([w.keys.name]);
    const badRadio = await h.post(h.body(w, {}, { [w.keys.kind]: "RadioSentinelValue" }));
    expect(badRadio.status).toBe(422);
    expect(json<{ fields: string[] }>(badRadio).fields).toEqual([w.keys.kind]);
    expect(badRadio.text).not.toContain("RadioSentinelValue");
    const badType = await h.post(
      h.body(w, {}, { [w.keys.note]: { nested: "ObjectSentinelValue" } }),
    );
    expect(badType.status).toBe(422);
    expect(badType.text).not.toContain("ObjectSentinelValue");
    expect((await rowsOf(w)).submissions).toBe(0);
  });

  it("answers a stale version with 409 form_changed and validates against the published one (pin 44)", async () => {
    reset();
    const w = await aWorld("stale");
    const forms = createFormsRepository({ sql: app as never, clock: h.clock });
    const current = await forms.getForm(w.scope, w.formId);
    await forms.saveDraft(w.scope, {
      formId: w.formId,
      expectedRowVersion: current.rowVersion,
      title: current.title,
      definition: current.published?.definition ?? current.draft?.definition,
      settings: current.published?.settings ?? current.draft?.settings,
    });
    const saved = await forms.getForm(w.scope, w.formId);
    const republished = await forms.publish(w.scope, {
      formId: w.formId,
      expectedRowVersion: saved.rowVersion,
    });
    const newer = republished.published?.number ?? 0;
    expect(newer).toBeGreaterThan(w.version);
    const stale = await h.post(h.body(w, { version: w.version }));
    expect(stale.status).toBe(409);
    expect(json(stale)).toEqual({ error: "form_changed" });
    expect((await rowsOf(w)).submissions).toBe(0);
    expect((await h.post(h.body(w, { version: newer }))).status).toBe(201);
  });

  it("requires under_18, forces a child for an under-18 date of birth and never lets an adult date lower a yes (pin 45)", async () => {
    reset();
    const w = await aWorld("age");
    const noFlag: Record<string, unknown> = h.body(w);
    delete noFlag["under_18"];
    expect((await h.post(noFlag)).status).toBe(422);
    expect(json<{ fields: string[] }>(await h.post({ ...noFlag, under_18: "no" })).fields).toEqual([
      "under_18",
    ]);
    const young = await h.post(h.body(w, {}, { [w.keys.dob]: yearsBefore(TODAY, 17, -1) }));
    expect(young.status).toBe(201);
    const yes = await h.post(
      h.body(w, { under_18: true }, { [w.keys.dob]: yearsBefore(TODAY, 40) }),
    );
    expect(yes.status).toBe(201);
    const adult = await h.post(h.body(w, {}, { [w.keys.dob]: yearsBefore(TODAY, 40) }));
    expect(adult.status).toBe(201);
    const rows = await h.submissionRows(w.scope);
    expect(rows.map((r) => r.is_minor)).toEqual([true, true, false]);
    expect(rows[0]?.child_answers).not.toBeNull();
    expect(rows[0]?.answers).toBeNull();
  });

  it("answers a bare 500 and writes nothing when the age decision itself throws (pin 45, decision failure is closed)", async () => {
    reset();
    const w = await aWorld("decfail");
    h.state.validate = () => {
      throw new TypeError("the decision broke");
    };
    try {
      const answer = await h.post(h.body(w));
      expect(answer.status).toBe(500);
      expect(answer.text).toBe("");
    } finally {
      h.state.validate = undefined;
    }
    const after = await rowsOf(w);
    expect(after.submissions).toBe(0);
    expect(after.persons).toBe(0);
    expect(h.calls.contact).toHaveLength(0);
    expect(h.calls.mail).toHaveLength(0);
  });

  it("leaves no submission row after a 422, so the insert cannot come before the validation (pin 28)", async () => {
    reset();
    const w = await aWorld("noinsert");
    const bad = await h.post(h.body(w, {}, { [w.keys.name]: { first: "", last: "" } }));
    expect(bad.status).toBe(422);
    expect((await rowsOf(w)).submissions).toBe(0);
    const unknown = await h.post(h.body(w, {}, { [newId()]: "x" }));
    expect(unknown.status).toBe(422);
    expect((await rowsOf(w)).submissions).toBe(0);
    expect(h.calls.contact).toHaveLength(0);
    expect(h.calls.mail).toHaveLength(0);
  });

  it("makes a child's submission only for a date of birth under 18, never for another date, even today or later (pin 99)", async () => {
    reset();
    const w = await aWorld("dobkind");
    for (const other of [TODAY, addDays(TODAY, 30), yearsBefore(TODAY, 5)]) {
      expect((await h.post(h.body(w, {}, { [w.keys.when]: other }))).status).toBe(201);
    }
    expect((await h.post(h.body(w, {}, { [w.keys.dob]: yearsBefore(TODAY, 10) }))).status).toBe(
      201,
    );
    const rows = await h.submissionRows(w.scope);
    expect(rows.map((r) => r.is_minor)).toEqual([false, false, false, true]);
  });

  it("makes a child's submission for an under-18 date of birth in the second repeater row (pin 100)", async () => {
    reset();
    const w = await aWorld("repeat");
    const row = (name: string, born: string) => ({
      [w.keys.familyName]: name,
      [w.keys.familyBorn]: born,
    });
    const answer = await h.post(
      h.body(
        w,
        {},
        {
          [w.keys.family]: [
            row("Elder", yearsBefore(TODAY, 50)),
            row("Younger", yearsBefore(TODAY, 9)),
          ],
        },
      ),
    );
    expect(answer.status).toBe(201);
    expect((await h.submissionRows(w.scope))[0]?.is_minor).toBe(true);
  });

  it("refuses a date of birth after the community's day with 422 and treats today as a child (pin 112)", async () => {
    reset();
    const w = await aWorld("future");
    const future = await h.post(h.body(w, {}, { [w.keys.dob]: addDays(TODAY, 1) }));
    expect(future.status).toBe(422);
    expect(json<{ fields: string[] }>(future).fields).toEqual([w.keys.dob]);
    expect((await rowsOf(w)).submissions).toBe(0);
    expect((await h.post(h.body(w, {}, { [w.keys.dob]: TODAY }))).status).toBe(201);
    expect((await h.submissionRows(w.scope))[0]?.is_minor).toBe(true);
  });

  it("returns the first reference for a replayed token, writes one row and starts the deferred work once (pin 51)", async () => {
    reset();
    const w = await aWorld("replay");
    const token = newId();
    const first = await h.post(h.body(w, { token }));
    const second = await h.post(h.body(w, { token }));
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(json<{ reference: string }>(second).reference).toBe(
      json<{ reference: string }>(first).reference,
    );
    await h.settle();
    expect((await rowsOf(w)).submissions).toBe(1);
    expect(h.calls.contact).toHaveLength(1);
    expect(h.calls.mail).toHaveLength(1);
  });

  it("makes exactly one KMS Decrypt for an adult and for a child submit and none for any refusal before the insert (pin 91)", async () => {
    reset();
    const w = await aWorld("kms");
    // The first use of a community may make its key; after that, none is generated.
    expect((await h.post(h.body(w))).status).toBe(201);
    resetAll();
    expect((await h.post(h.body(w))).status).toBe(201);
    expect(kmsCalls.decrypt).toBe(1);
    expect(kmsCalls.generateDataKey).toBe(0);
    resetAll();
    expect((await h.post(h.body(w, { under_18: true }))).status).toBe(201);
    expect(kmsCalls.decrypt).toBe(1);
    expect(kmsCalls.generateDataKey).toBe(0);
    resetAll();
    const refusals = [
      await h.post(h.body(w, { version: w.version + 3 })),
      await h.post(h.body(w, {}, { [w.keys.name]: { first: "", last: "" } })),
      await h.post(h.body(w, { form: "no-such-form" })),
      await h.post(h.body(w, {}), { origin: OTHER_ORIGIN }),
    ];
    expect(refusals.map((r) => r.status)).toEqual([409, 422, 404, 404]);
    expect(kmsCalls.decrypt).toBe(0);
    expect(kmsCalls.generateDataKey).toBe(0);
  });

  it("skips the limiter, makes one Turnstile call and no KMS Decrypt for an unknown community, and skips the key for an unknown form (pin 110)", async () => {
    reset();
    const w = await aWorld("unknown");
    const before = await rowsOf(w);
    const ghost = await h.post(h.body(w, { community: newId() }));
    expect(ghost.status).toBe(404);
    expect(h.calls.turnstile).toBe(1);
    expect(kmsCalls.decrypt).toBe(0);
    expect(await rowsOf(w)).toEqual(before);
    resetAll();
    const noForm = await h.post(h.body(w, { form: "no-such-form" }));
    expect(noForm.status).toBe(404);
    expect(h.calls.turnstile).toBe(1);
    expect(kmsCalls.decrypt).toBe(0);
    expect((await rowsOf(w)).limiter).toBe(1);
  });

  it("counts the schema read per address and community, answers the 61st with 429 and skips the limiter for an unknown community (pin 101)", async () => {
    reset();
    const w = await aWorld("readlimit");
    for (let i = 0; i < 60; i += 1) {
      expect((await h.get(w.scope.communityId, w.slug)).status, `read ${i + 1}`).toBe(200);
    }
    const sixtyFirst = await h.get(w.scope.communityId, w.slug);
    expect(sixtyFirst.status).toBe(429);
    expect(sixtyFirst.headers.get("retry-after")).toBe("60");
    const limiterBefore = await rowsOf(w);
    expect((await h.get(newId(), w.slug)).status).toBe(404);
    expect(await rowsOf(w)).toEqual(limiterBefore);
  });

  it("pin 52: the submit and the schema read limit across letter cases of the community id", async () => {
    reset();
    const w = await aWorld("casesubmit");
    const upper = { community: w.scope.communityId.toUpperCase() };
    for (let i = 0; i < 10; i += 1) {
      const over = i % 2 === 0 ? upper : {};
      expect((await h.post(h.body(w, over))).status, `submit ${i + 1}`).toBe(201);
    }
    expect((await h.post(h.body(w, upper))).status).toBe(429);
    expect((await h.post(h.body(w))).status).toBe(429);
    expect((await rowsOf(w)).limiter).toBe(1);
    const r = await aWorld("caseread");
    for (let i = 0; i < 60; i += 1) {
      const id = i % 2 === 0 ? r.scope.communityId.toUpperCase() : r.scope.communityId;
      expect((await h.get(id, r.slug)).status, `read ${i + 1}`).toBe(200);
    }
    expect((await h.get(r.scope.communityId.toUpperCase(), r.slug)).status).toBe(429);
    expect((await h.get(r.scope.communityId, r.slug)).status).toBe(429);
  });

  it("calls no contact indexes for a child and one call, with the typed phone, for an adult (pin 109)", async () => {
    reset();
    const w = await aWorld("noindex");
    expect((await h.post(h.body(w, { under_18: true }))).status).toBe(201);
    await h.settle();
    expect(h.calls.contactIndexes).toHaveLength(0);
    expect(h.calls.contact).toHaveLength(0);
    expect(h.calls.mail).toHaveLength(1);
    expect(h.calls.mail[0]?.isChild).toBe(true);
    expect(h.calls.mail[0]?.confirmationTo).toBeNull();
    expect((await h.post(h.body(w, {}, { [w.keys.phone]: "0491 570 101" }))).status).toBe(201);
    expect(h.calls.contactIndexes).toHaveLength(1);
  });

  it("strips a bracketed phone once, hands the stripped value to the contact work, keeps the typed text sealed and finds the row by the typed email and phone (pin 111)", async () => {
    reset();
    const w = await aWorld("phone");
    const typedPhone = "(0491) 570-102";
    const typedEmail = `Sentinel.${newId().slice(-8)}@Example.org`;
    const answer = await h.post(
      h.body(w, {}, { [w.keys.phone]: typedPhone, [w.keys.email]: typedEmail }),
    );
    expect(answer.status).toBe(201);
    await h.settle();
    expect(h.calls.contact[0]?.mapped.phone).toBe("0491 570102");
    expect(h.calls.contactIndexes[0]?.phone).toBe("0491 570102");
    const reference = json<{ reference: string }>(answer).reference;
    const enquiries = createEnquiriesRepository({
      sql: app as never,
      clock: h.clock,
      sealer: h.sealer,
    });
    for (const search of [typedEmail, typedEmail.toLowerCase(), typedPhone, "0491570102"]) {
      const found = await enquiries.list(w.scope, { filters: { search } });
      expect(
        found.rows.map((r) => r.reference),
        search,
      ).toEqual([reference]);
    }
    // The sealed answer keeps what was typed: the plaintext is in no column.
    const rows = await h.submissionRows(w.scope);
    expect(rows.some((r) => r.text.includes("570-102"))).toBe(false);
  });

  it(
    "resolves the 201 while the contact port is still pending (pin 93)",
    { timeout: 20_000 },
    async () => {
      reset();
      const w = await aWorld("pendingcontact");
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      h.state.contact = () => held;
      const answer = await h.post(h.body(w));
      expect(answer.status).toBe(201);
      expect(h.calls.contact).toHaveLength(1);
      expect(h.deferred.size().running).toBe(1);
      release();
      await h.settle();
      expect(h.deferred.size().running).toBe(0);
    },
  );

  it(
    "resolves the 201 while the mail port is still pending (pin 94)",
    { timeout: 20_000 },
    async () => {
      reset();
      const w = await aWorld("pendingmail");
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      h.state.mail = () => held;
      const answer = await h.post(h.body(w));
      expect(answer.status).toBe(201);
      expect(h.deferred.size().running).toBe(1);
      release();
      await h.settle();
      expect(h.calls.mail).toHaveLength(1);
    },
  );

  it("never fails a submit because the contact work or the mail fails and logs the error class only (pin 71)", async () => {
    reset();
    const w = await aWorld("failures");
    h.state.contact = () =>
      Promise.reject(new TypeError("SentinelFailureText sentinel.fail@example.org"));
    h.state.mail = () => Promise.reject(new RangeError("SentinelMailText"));
    const answer = await h.post(h.body(w));
    expect(answer.status).toBe(201);
    await h.settle();
    expect((await rowsOf(w)).submissions).toBe(1);
    expect(h.calls.mail).toHaveLength(1);
    const logged = JSON.stringify([...h.logs, ...h.deferredLogs]);
    expect(logged).toContain("TypeError");
    expect(logged).toContain("RangeError");
    expect(logged).not.toContain("SentinelFailureText");
    expect(logged).not.toContain("SentinelMailText");
    expect(logged).not.toContain("sentinel.fail");
  });

  it("answers a new, a repeated and a failing-contact submit with the same bytes and headers, the contact work not awaited (pins 64 and 67)", async () => {
    reset();
    const w = await aWorld("same");
    const email = `sentinel.${newId().slice(-8)}@example.org`;
    const shape = (answer: Answer) => ({
      status: answer.status,
      body: answer.text.replace(/\d{8}-[A-Z0-9]{6}/, "REFERENCE"),
      headers: [...answer.headers.entries()]
        .filter(([name]) => !["date", "x-request-id", "content-length"].includes(name))
        .sort(),
    });
    const first = shape(await h.post(h.body(w, {}, { [w.keys.email]: email })));
    const repeated = shape(await h.post(h.body(w, {}, { [w.keys.email]: email })));
    h.state.contact = () => Promise.reject(new Error("contact failed"));
    const failing = shape(await h.post(h.body(w, {}, { [w.keys.email]: email })));
    expect(repeated).toEqual(first);
    expect(failing).toEqual(first);
    await h.settle();
  });

  // ---- Conditional logic at submit (Task 3). Each test uses two organisations, each with its own
  // community and the same ruled form, and shows the other community is untouched.

  type Ruled = { slug: string; formId: string; version: number; keys: RuledKeys };
  type RuledKeys = { choose: string; detail: string; dob: string; mail: string };

  /** A ruled form: a radio, then a text, a date of birth and an email that show only for "a". */
  async function ruledForm(w: World): Promise<Ruled> {
    const keys: RuledKeys = { choose: newId(), detail: newId(), dob: newId(), mail: newId() };
    const showWhenA = { field: keys.choose, operator: "equals" as const, values: ["a"] };
    const definition: FormDefinition = {
      confirmationMessage: "Thank you. We have received your message.",
      fields: [
        {
          key: keys.choose,
          type: "radio",
          label: "Choose",
          required: false,
          width: "full",
          options: [
            { value: "a", label: "A" },
            { value: "b", label: "B" },
          ],
        },
        {
          key: keys.detail,
          type: "text",
          label: "Detail",
          required: false,
          width: "full",
          visibleWhen: showWhenA,
        },
        {
          key: keys.dob,
          type: "date",
          label: "Date of birth",
          required: false,
          width: "half",
          dateKind: "date_of_birth",
          visibleWhen: showWhenA,
        },
        {
          key: keys.mail,
          type: "email",
          label: "Email",
          required: false,
          width: "full",
          mapping: "email",
          visibleWhen: showWhenA,
        },
      ],
    };
    const forms = createFormsRepository({ sql: app as never, clock: h.clock });
    const created = await forms.createForm(w.scope, {
      actorUserId: newId(),
      title: "Ruled form",
      definition,
      settings: { saveContacts: true, confirmationFieldKey: null },
    });
    const published = await forms.publish(w.scope, {
      formId: created.id,
      expectedRowVersion: created.rowVersion,
    });
    return {
      slug: created.slug,
      formId: created.id,
      version: published.published?.number ?? 1,
      keys,
    };
  }

  function ruledBody(
    w: World,
    r: Ruled,
    answers: Record<string, unknown>,
    over: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      community: w.scope.communityId,
      form: r.slug,
      version: r.version,
      token: newId(),
      turnstile_token: "synthetic-token",
      under_18: false,
      answers,
      ...over,
    };
  }

  it("FU-12 an answer sent for a hidden field gets 201 and is absent from the opened answers (pin 12)", async () => {
    reset();
    const w = await aWorld("hidden-answer");
    const other = await aWorld("hidden-answer-other");
    const r = await ruledForm(w);
    await ruledForm(other);
    const hidden = await h.post(
      ruledBody(w, r, { [r.keys.choose]: "b", [r.keys.detail]: "HiddenDetailSentinel" }),
    );
    expect(hidden.status).toBe(201);
    expect(hidden.text).not.toContain("HiddenDetailSentinel");
    const nested = await h.post(
      ruledBody(w, r, { [r.keys.choose]: "b", [r.keys.detail]: { nested: "x" } }),
    );
    expect(nested.status).toBe(201);
    const shown = await h.post(
      ruledBody(w, r, { [r.keys.choose]: "a", [r.keys.detail]: "ShownDetail" }),
    );
    expect(shown.status).toBe(201);
    const rows = await h.submissionRows(w.scope);
    const enquiries = createEnquiriesRepository({
      sql: app as never,
      clock: h.clock,
      sealer: h.sealer,
    });
    const opened = async (reference: string) => {
      const row = rows.find((x) => x.reference === reference);
      return (await enquiries.get(w.scope, row?.id ?? "")).confidential;
    };
    expect(await opened(json<{ reference: string }>(hidden).reference)).toEqual({
      [r.keys.choose]: "b",
    });
    expect(await opened(json<{ reference: string }>(nested).reference)).toEqual({
      [r.keys.choose]: "b",
    });
    expect(await opened(json<{ reference: string }>(shown).reference)).toEqual({
      [r.keys.choose]: "a",
      [r.keys.detail]: "ShownDetail",
    });
    expect((await rowsOf(other)).submissions).toBe(0);
  });

  it("FU-13 a hidden date of birth under 18 does not make a child's submission (pin 13)", async () => {
    reset();
    const w = await aWorld("hidden-dob");
    const other = await aWorld("hidden-dob-other");
    const r = await ruledForm(w);
    await ruledForm(other);
    const hidden = await h.post(
      ruledBody(w, r, { [r.keys.choose]: "b", [r.keys.dob]: yearsBefore(TODAY, 12) }),
    );
    expect(hidden.status).toBe(201);
    const reference = json<{ reference: string }>(hidden).reference;
    const row = (await h.submissionRows(w.scope)).find((x) => x.reference === reference);
    expect(row?.is_minor).toBe(false);
    expect(row?.child_answers).toBeNull();
    expect((await rowsOf(other)).submissions).toBe(0);
  });

  it("FU-14 a hidden email neither calls the contact indexes with a value nor maps a contact (pin 14)", async () => {
    reset();
    const w = await aWorld("hidden-email");
    const other = await aWorld("hidden-email-other");
    const r = await ruledForm(w);
    await ruledForm(other);
    const email = `sentinel.${newId().slice(-8)}@example.org`;
    const shown = await h.post(ruledBody(w, r, { [r.keys.choose]: "a", [r.keys.mail]: email }));
    expect(shown.status).toBe(201);
    await h.settle();
    expect(h.calls.contactIndexes).toEqual([{ email, phone: null }]);
    h.resetCounters();
    const hidden = await h.post(ruledBody(w, r, { [r.keys.choose]: "b", [r.keys.mail]: email }));
    expect(hidden.status).toBe(201);
    await h.settle();
    expect(h.calls.contactIndexes).toEqual([{ email: null, phone: null }]);
    expect(h.calls.contact).toHaveLength(1);
    expect(h.calls.contact[0]?.mapped).toEqual({});
    const reference = json<{ reference: string }>(hidden).reference;
    const row = (await h.submissionRows(w.scope)).find((x) => x.reference === reference);
    expect(row?.submitter_email_bidx).toBeNull();
    expect(row?.submitter_phone_bidx).toBeNull();
    expect((await rowsOf(other)).submissions).toBe(0);
  });

  it("FU-22 under_18 true with every date of birth hidden is still a child's submission (pin 22, flag half)", async () => {
    reset();
    const w = await aWorld("flag-hidden");
    const other = await aWorld("flag-hidden-other");
    const r = await ruledForm(w);
    await ruledForm(other);
    const flagged = await h.post(ruledBody(w, r, { [r.keys.choose]: "b" }, { under_18: true }));
    expect(flagged.status).toBe(201);
    const reference = json<{ reference: string }>(flagged).reference;
    const row = (await h.submissionRows(w.scope)).find((x) => x.reference === reference);
    expect(row?.is_minor).toBe(true);
    expect(row?.child_answers).not.toBeNull();
    expect(row?.answers).toBeNull();
    expect((await rowsOf(other)).submissions).toBe(0);
  });

  // Step 10a (Task 15): the files of a submission are checked before anything is saved. Synthetic
  // bytes only; every object is put in the harness's fake bucket, the way the browser's POST would.
  const TEN_MIB = 10 * 1024 * 1024;

  async function fileWorld(label: string) {
    const w = await aWorld(label);
    const form = await h.addFileForm(w.scope, `Files ${label}`);
    return { w, form };
  }

  it("FU-46 a replay returns the first reference before any file work", async () => {
    reset();
    const { w, form } = await fileWorld("replay");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    const body = h.fileBody(w.scope, form, up.token);
    const first = await h.post(body);
    expect(first.status).toBe(201);
    // The first submit ran step 10a: it read the object (head, then the copy's source).
    expect(h.store.callsOf("head").length).toBeGreaterThan(0);
    const reference = json<{ reference: string }>(first).reference;
    // The object is gone. A replay that looked at the file would now be refused.
    h.store.objects.delete(up.key);
    const before = h.store.calls.length;
    const again = await h.post(body);
    expect(again.status).toBe(201);
    expect(json<{ reference: string }>(again).reference).toBe(reference);
    expect(h.store.calls.slice(before)).toEqual([]);
    expect((await rowsOf(w)).submissions).toBe(1);
  });

  it("FU-46 the named hooks run in order: after the replay check, then after 10a, before the save", async () => {
    reset();
    const { w, form } = await fileWorld("hooks");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    const order: string[] = [];
    h.state.afterReplayCheck = () => {
      order.push("replay");
    };
    h.state.afterFilesChecked = async () => {
      const saved = await rowsOf(w);
      order.push(`files:${saved.submissions}`);
    };
    const answer = await h.post(h.fileBody(w.scope, form, up.token));
    expect(answer.status).toBe(201);
    expect(order).toEqual(["replay", "files:0"]);
  });

  it("FU-38 an expired token is refused at 10a with its field key, and nothing is saved", async () => {
    reset();
    const { w, form } = await fileWorld("expired");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    // The literal 3,600 second life of the token: expires_at <= now.
    h.state.offsetMs = 3_600_000;
    const heads = h.store.callsOf("head").length;
    const answer = await h.post(h.fileBody(w.scope, form, up.token));
    expect(answer.status).toBe(422);
    expect(json(answer)).toEqual({ error: "invalid_answers", fields: [form.fileKey] });
    expect((await rowsOf(w)).submissions).toBe(0);
    // Refused on the token row, before the object was looked at.
    expect(h.store.callsOf("head")).toHaveLength(heads);
  });

  it("FU-15 a token of another form, another version, another field or another community is refused at 10a", async () => {
    reset();
    const { w, form } = await fileWorld("scope");
    const other = await h.addFileForm(w.scope, "Another form in the same community");
    const elsewhere = await aWorld("scope-elsewhere");
    const elsewhereForm = await h.addFileForm(elsewhere.scope, "Form elsewhere");
    const otherForm = await h.uploadFile(w.scope, other, pdfBytes());
    // A real version of another form in this community: the foreign keys hold, the version differs.
    const otherVersion = await h.uploadFile(
      w.scope,
      { ...form, versionId: other.versionId },
      pdfBytes(),
    );
    const otherField = await h.uploadFile(w.scope, form, pdfBytes(), { fieldKey: newId() });
    const otherCommunity = await h.uploadFile(elsewhere.scope, elsewhereForm, pdfBytes());
    const heads = h.store.callsOf("head").length;
    for (const up of [otherForm, otherVersion, otherField, otherCommunity]) {
      const answer = await h.post(h.fileBody(w.scope, form, up.token));
      expect(answer.status).toBe(422);
      expect(json(answer)).toEqual({ error: "invalid_answers", fields: [form.fileKey] });
    }
    expect((await rowsOf(w)).submissions).toBe(0);
    expect(h.store.callsOf("head")).toHaveLength(heads);
  });

  it("FU-39 a missing, over-size, wrong-bytes or changed object is 422 with the field key, and nothing is saved", async () => {
    reset();
    const { w, form } = await fileWorld("refusals");
    const missing = await h.uploadFile(w.scope, form, pdfBytes());
    h.store.objects.delete(missing.key);
    // The declared size is 2,048; the object is 11 MiB. The check is against the object.
    const tooLarge = await h.uploadFile(w.scope, form, pdfBytes(TEN_MIB + 1024 * 1024), {
      declaredSize: 2048,
    });
    const wrongBytes = await h.uploadFile(
      w.scope,
      form,
      new TextEncoder().encode("plain text, not a PDF"),
    );
    for (const up of [missing, tooLarge, wrongBytes]) {
      const answer = await h.post(h.fileBody(w.scope, form, up.token));
      expect(answer.status).toBe(422);
      expect(json(answer)).toEqual({ error: "invalid_answers", fields: [form.fileKey] });
    }
    // The object is replaced after its head was read: the ranged read is pinned to the old ETag.
    const changed = await h.uploadFile(w.scope, form, pdfBytes());
    h.store.before.set("readPrefix", () => {
      h.store.put(changed.key, pdfBytes(2048));
    });
    const replaced = await h.post(h.fileBody(w.scope, form, changed.token));
    expect(replaced.status).toBe(422);
    expect(json(replaced)).toEqual({ error: "invalid_answers", fields: [form.fileKey] });
    expect((await rowsOf(w)).submissions).toBe(0);
  });

  it("FU-39 a store failure is 503, saves nothing, and a retry with the same body succeeds", async () => {
    reset();
    const { w, form } = await fileWorld("store-failure");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    const body = h.fileBody(w.scope, form, up.token);
    h.store.failOn.add("head");
    const failed = await h.post(body);
    h.store.failOn.delete("head");
    expect(failed.status).toBe(503);
    expect(json(failed)).toEqual({ error: "unavailable" });
    expect((await rowsOf(w)).submissions).toBe(0);
    // The same failure, named by the files service as a store failure: still a 503, not a refusal.
    h.store.before.set("head", () => {
      throw new FilesError("store_failed");
    });
    const named = await h.post(body);
    expect(named.status).toBe(503);
    expect(json(named)).toEqual({ error: "unavailable" });
    expect((await rowsOf(w)).submissions).toBe(0);
    const retry = await h.post(body);
    expect(retry.status).toBe(201);
    expect((await rowsOf(w)).submissions).toBe(1);
  });

  it("FU-50 a child's file takes the same checks and the 10 MiB limit, and a valid one is accepted at 10a", async () => {
    reset();
    const { w, form } = await fileWorld("child");
    const tooLarge = await h.uploadFile(w.scope, form, pdfBytes(TEN_MIB + 1024 * 1024), {
      declaredSize: 2048,
    });
    const wrongBytes = await h.uploadFile(
      w.scope,
      form,
      new TextEncoder().encode("plain text, not a PDF"),
    );
    for (const up of [tooLarge, wrongBytes]) {
      const answer = await h.post(h.fileBody(w.scope, form, up.token, { under_18: true }));
      expect(answer.status).toBe(422);
      expect(json(answer)).toEqual({ error: "invalid_answers", fields: [form.fileKey] });
    }
    expect((await rowsOf(w)).submissions).toBe(0);
    const valid = await h.uploadFile(w.scope, form, pdfBytes());
    const accepted = await h.post(h.fileBody(w.scope, form, valid.token, { under_18: true }));
    expect(accepted.status).toBe(201);
    const row = (await h.submissionRows(w.scope))[0];
    expect(row?.is_minor).toBe(true);
  });

  it("FU-86 an overrun of 10a answers 503, saves nothing, and a retry succeeds; the budget is 20 seconds", async () => {
    reset();
    const { w, form } = await fileWorld("budget");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    const budgets: number[] = [];
    h.state.withDeadline = (ms) => {
      budgets.push(ms);
      return Promise.reject(new Error("deadline_exceeded"));
    };
    const body = h.fileBody(w.scope, form, up.token);
    const overrun = await h.post(body);
    expect(overrun.status).toBe(503);
    expect(json(overrun)).toEqual({ error: "unavailable" });
    expect(budgets).toEqual([20_000]);
    expect((await rowsOf(w)).submissions).toBe(0);
    h.state.withDeadline = undefined;
    const retry = await h.post(body);
    expect(retry.status).toBe(201);
    expect((await rowsOf(w)).submissions).toBe(1);
  });

  // Review of Task 15 (amendment A18): the refusals of 10a, read from the rows and the store.
  type Scope = World["scope"];

  /** The link row of one upload token, read as the app role. */
  async function linkOf(scope: Scope, token: string) {
    return withAppTransaction(app as never, scope, async (tx) => {
      const [row] = await tx<
        { file_id: string; claimed_at: Date | null; submission_id: string | null }[]
      >`select file_id, claimed_at, submission_id from app.form_submission_files where id = ${token}::uuid`;
      return row;
    });
  }

  async function fileStatusOf(scope: Scope, fileId: string): Promise<string | undefined> {
    return withAppTransaction(app as never, scope, async (tx) => {
      const [row] = await tx<{ status: string }[]>`
        select status from app.files where id = ${fileId}::uuid`;
      return row?.status;
    });
  }

  async function setLink(
    scope: Scope,
    token: string,
    change: {
      claimedAt?: Date;
      submissionId?: string;
      fieldKey?: string;
      fileId?: string;
      formId?: string;
      versionId?: string;
    },
  ): Promise<void> {
    await withAppTransaction(app as never, scope, async (tx) => {
      if (change.claimedAt !== undefined) {
        await tx`update app.form_submission_files set claimed_at = ${change.claimedAt} where id = ${token}::uuid`;
      }
      if (change.submissionId !== undefined) {
        await tx`update app.form_submission_files set submission_id = ${change.submissionId}::uuid where id = ${token}::uuid`;
      }
      if (change.fieldKey !== undefined) {
        await tx`update app.form_submission_files set field_key = ${change.fieldKey}::uuid where id = ${token}::uuid`;
      }
      if (change.fileId !== undefined) {
        await tx`update app.form_submission_files set file_id = ${change.fileId}::uuid where id = ${token}::uuid`;
      }
      if (change.formId !== undefined && change.versionId !== undefined) {
        await tx`
          update app.form_submission_files
          set form_id = ${change.formId}::uuid, version_id = ${change.versionId}::uuid
          where id = ${token}::uuid`;
      }
    });
  }

  /** A barrier: each caller waits until `parties` callers have arrived. No timer and no sleep. */
  function barrier(parties: number): () => Promise<void> {
    let arrived = 0;
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    return async () => {
      arrived += 1;
      if (arrived === parties) {
        open();
      }
      await gate;
    };
  }

  /** Runs every transaction of the requests through a session that records each statement's text. */
  function recordStatements(into: string[]): () => void {
    const original = h.deps.checkout;
    Object.assign(h.deps, {
      checkout: (role: "app" | "platform", run: (sql: unknown) => Promise<unknown>) =>
        original(role, (sql) => run(recordingSql(sql as object, into))),
    });
    return () => Object.assign(h.deps, { checkout: original });
  }

  /** Swaps the files service the route builds, for one test; the returned function puts it back. */
  function wrapFiles(wrap: (service: FilesService) => FilesService): () => void {
    const original = h.deps.files;
    if (original === undefined) {
      throw new Error("the harness builds a files service");
    }
    Object.assign(h.deps, { files: (sql: unknown) => wrap(original(sql)) });
    return () => Object.assign(h.deps, { files: original });
  }

  /** Wraps a session or a transaction: each tagged statement and each `unsafe` text lands in `into`. */
  function recordingSql(target: object, into: string[]): object {
    const call = (self: object, name: PropertyKey, args: unknown[]): unknown => {
      const method = Reflect.get(self, name, self) as (...a: unknown[]) => unknown;
      return Reflect.apply(method, self, args);
    };
    return new Proxy(target, {
      apply(fn, self, args: unknown[]) {
        const [first] = args;
        into.push(Array.isArray(first) ? first.join("?") : String(first));
        return Reflect.apply(fn as (...a: unknown[]) => unknown, self, args) as unknown;
      },
      get(obj, property) {
        if (property === "begin") {
          return (...args: unknown[]) => {
            const body = args[args.length - 1] as (tx: object) => unknown;
            return call(obj, "begin", [
              ...args.slice(0, -1),
              (tx: object) => body(recordingSql(tx, into)),
            ]);
          };
        }
        if (property === "unsafe") {
          return (text: string, ...rest: unknown[]) => {
            into.push(text);
            return call(obj, "unsafe", [text, ...rest]);
          };
        }
        const value = Reflect.get(obj, property, obj) as unknown;
        return typeof value === "function"
          ? (value as (...a: unknown[]) => unknown).bind(obj)
          : value;
      },
    });
  }

  async function onlySubmissionId(scope: Scope): Promise<string> {
    return withAppTransaction(app as never, scope, async (tx) => {
      const [row] = await tx<{ id: string }[]>`
        select id from app.form_submissions
        where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid`;
      return row?.id ?? "";
    });
  }

  it("FU-39 a refused file's upload rows are discarded", async () => {
    reset();
    const { w, form } = await fileWorld("discard");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    const link = await linkOf(w.scope, up.token);
    expect(await fileStatusOf(w.scope, link?.file_id ?? "")).toBe("pending");
    // The files service refuses the file with not_found, a refusal the route discards.
    h.store.before.set("head", () => {
      throw new FilesError("not_found");
    });
    const refused = await h.post(h.fileBody(w.scope, form, up.token));
    h.store.before.delete("head");
    expect(refused.status).toBe(422);
    expect(json(refused)).toEqual({ error: "invalid_answers", fields: [form.fileKey] });
    expect((await rowsOf(w)).submissions).toBe(0);
    // The refused file's row is discarded, and its link row is no use to a later submit.
    expect(await fileStatusOf(w.scope, link?.file_id ?? "")).toBe("discarded");
    const again = await h.post(h.fileBody(w.scope, form, up.token));
    expect(again.status).toBe(422);
    expect(json(again)).toEqual({ error: "invalid_answers", fields: [form.fileKey] });
    expect((await rowsOf(w)).submissions).toBe(0);
  });

  it("FU-39 not_ready and invalid_input from the files service are refusals (422), not 503", async () => {
    reset();
    const { w, form } = await fileWorld("codes");
    for (const code of ["not_ready", "invalid_input"] as const) {
      const up = await h.uploadFile(w.scope, form, pdfBytes());
      h.store.before.set("head", () => {
        throw new FilesError(code);
      });
      const answer = await h.post(h.fileBody(w.scope, form, up.token));
      h.store.before.delete("head");
      expect(answer.status, code).toBe(422);
      expect(json(answer), code).toEqual({ error: "invalid_answers", fields: [form.fileKey] });
    }
    expect((await rowsOf(w)).submissions).toBe(0);
  });

  it("FU-38 a claimed token and a token with a submission are refused at 10a", async () => {
    reset();
    const { w, form } = await fileWorld("claimed");
    // A token already claimed, with no submission: refused on the token row, before the object.
    const claimed = await h.uploadFile(w.scope, form, pdfBytes());
    await setLink(w.scope, claimed.token, { claimedAt: CLOCK });
    const heads = h.store.callsOf("head").length;
    const taken = await h.post(h.fileBody(w.scope, form, claimed.token));
    expect(taken.status).toBe(422);
    expect(json(taken)).toEqual({ error: "invalid_answers", fields: [form.fileKey] });
    expect(h.store.callsOf("head")).toHaveLength(heads);
    // A token that has a submission: its own first submit claims it, then a new client token
    // (not a replay) meets the same upload token at 10a.
    const used = await h.uploadFile(w.scope, form, pdfBytes());
    const saved = await h.post(h.fileBody(w.scope, form, used.token));
    expect(saved.status).toBe(201);
    expect((await linkOf(w.scope, used.token))?.submission_id).toBe(
      await onlySubmissionId(w.scope),
    );
    const headsAgain = h.store.callsOf("head").length;
    const again = await h.post(h.fileBody(w.scope, form, used.token));
    expect(again.status).toBe(422);
    expect(json(again)).toEqual({ error: "invalid_answers", fields: [form.fileKey] });
    expect(h.store.callsOf("head")).toHaveLength(headsAgain);
    expect((await rowsOf(w)).submissions).toBe(1);
  });

  it("FU-39 a 10a failure logs its class and nothing else", async () => {
    reset();
    const { w, form } = await fileWorld("log-class");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    const start = h.logs.length;
    // A store failure named by the files service.
    h.store.before.set("head", () => {
      throw new FilesError("store_failed");
    });
    expect((await h.post(h.fileBody(w.scope, form, up.token))).status).toBe(503);
    h.store.before.delete("head");
    // An unknown error: its message must never reach a log.
    h.store.failOn.add("head");
    expect((await h.post(h.fileBody(w.scope, form, up.token))).status).toBe(503);
    h.store.failOn.delete("head");
    // An overrun of the budget.
    h.state.withDeadline = () => Promise.reject(new DeadlineExceeded(20_000));
    expect((await h.post(h.fileBody(w.scope, form, up.token))).status).toBe(503);
    h.state.withDeadline = undefined;
    const logged = h.logs.slice(start);
    const failures = logged.filter((entry) => entry.message === "forms_files_failed");
    expect(failures.map((entry) => entry.fields)).toEqual([
      { errorClass: "store_failed" },
      { errorClass: "unknown" },
      { errorClass: "deadline" },
    ]);
    const text = JSON.stringify(logged);
    expect(text).not.toContain("fake_head_failed");
    expect(text).not.toContain(up.key);
    expect(text).not.toContain("tax.pdf");
    expect((await rowsOf(w)).submissions).toBe(0);
  });

  // Step 11 (Task 16): the claim is one conditional update, bound to the token's community, form,
  // version, field and clock; a replay claims nothing; the statement timeout is the first statement.
  it("FU-34 the claim is bound to the community, the bound clock and no SQL now()", () => {
    expect(CLAIM_SQL).toContain("org_id = current_setting('app.org_id')::uuid");
    expect(CLAIM_SQL).toContain("community_id = current_setting('app.community_id')::uuid");
    expect(CLAIM_SQL).toContain("expires_at > $2");
    expect(CLAIM_SQL).not.toMatch(/\bnow\(\)/);
  });

  it("FU-35 a token moved to another form and version is refused at step 11, and nothing is saved", async () => {
    reset();
    const { w, form } = await fileWorld("form-version");
    const other = await h.addFileForm(w.scope, "Another form, same community");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    h.state.afterFilesChecked = () =>
      setLink(w.scope, up.token, { formId: other.formId, versionId: other.versionId });
    const answer = await h.post(h.fileBody(w.scope, form, up.token));
    h.state.afterFilesChecked = undefined;
    expect(answer.status).toBe(422);
    expect(json(answer)).toEqual({ error: "invalid_answers", fields: [form.fileKey] });
    expect((await rowsOf(w)).submissions).toBe(0);
    expect((await linkOf(w.scope, up.token))?.submission_id ?? null).toBeNull();
  });

  it("FU-35 the claim statement is bound to the form and the version", () => {
    expect(CLAIM_SQL).toContain("form_id = $4::uuid");
    expect(CLAIM_SQL).toContain("version_id = $5::uuid");
  });

  it("FU-36 a token whose field key differs at step 11 is refused there, and nothing is saved", async () => {
    reset();
    const { w, form } = await fileWorld("field");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    h.state.afterFilesChecked = () => setLink(w.scope, up.token, { fieldKey: newId() });
    const answer = await h.post(h.fileBody(w.scope, form, up.token));
    h.state.afterFilesChecked = undefined;
    expect(answer.status).toBe(422);
    expect(json(answer)).toEqual({ error: "invalid_answers", fields: [form.fileKey] });
    expect((await rowsOf(w)).submissions).toBe(0);
  });

  it("FU-36 the claim statement is bound to the field key", () => {
    expect(CLAIM_SQL).toContain("field_key = $6::uuid");
  });

  it("FU-37 two submits with different client tokens and one upload token: exactly one 201, the other 422", async () => {
    reset();
    const { w, form } = await fileWorld("race");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    h.state.afterFilesChecked = barrier(2);
    let answers: Answer[] = [];
    try {
      answers = await Promise.all([
        h.post(h.fileBody(w.scope, form, up.token)),
        h.post(h.fileBody(w.scope, form, up.token)),
      ]);
    } finally {
      h.state.afterFilesChecked = undefined;
    }
    expect(answers.map((answer) => answer.status).sort()).toEqual([201, 422]);
    const refused = answers.find((answer) => answer.status === 422);
    expect(refused === undefined ? null : json(refused)).toEqual({
      error: "invalid_answers",
      fields: [form.fileKey],
    });
    expect((await rowsOf(w)).submissions).toBe(1);
  });

  it("FU-37 the claim is one conditional update: one statement on the link table, and a used token is refused", async () => {
    reset();
    const { w, form } = await fileWorld("one-statement");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    const seen: string[] = [];
    const restore = recordStatements(seen);
    h.state.afterFilesChecked = () => {
      seen.length = 0;
    };
    let first: Answer;
    try {
      first = await h.post(h.fileBody(w.scope, form, up.token));
    } finally {
      restore();
      h.state.afterFilesChecked = undefined;
    }
    expect(first.status).toBe(201);
    expect(seen.filter((text) => text.includes("form_submission_files"))).toEqual([CLAIM_SQL]);
    const again = await h.post(h.fileBody(w.scope, form, up.token));
    expect(again.status).toBe(422);
    expect((await rowsOf(w)).submissions).toBe(1);
  });

  it("FU-38 a token that expires before step 11 is refused there, at the literal 3,600 second boundary", async () => {
    reset();
    const { w, form } = await fileWorld("expiry-step11");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    // 10a sees the token unexpired; step 11's bound clock is exactly the expiry instant.
    h.state.afterFilesChecked = () => {
      h.state.offsetMs = 3_600_000;
    };
    const answer = await h.post(h.fileBody(w.scope, form, up.token));
    h.state.afterFilesChecked = undefined;
    expect(answer.status).toBe(422);
    expect(json(answer)).toEqual({ error: "invalid_answers", fields: [form.fileKey] });
    expect((await rowsOf(w)).submissions).toBe(0);
  });

  it("FU-40 a FilesError from claimForAttach is a 422 with the field key, not a 500", async () => {
    reset();
    const { w, form } = await fileWorld("claim-error");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    const restore = wrapFiles((service) => ({
      ...service,
      claimForAttach: () => Promise.reject(new FilesError("not_ready")),
    }));
    let answer: Answer;
    try {
      answer = await h.post(h.fileBody(w.scope, form, up.token));
    } finally {
      restore();
    }
    expect(answer.status).toBe(422);
    expect(json(answer)).toEqual({ error: "invalid_answers", fields: [form.fileKey] });
    expect((await rowsOf(w)).submissions).toBe(0);
  });

  it("FU-45 a fault after the claim saves nothing, and the claim rolls back with it", async () => {
    reset();
    const { w, form } = await fileWorld("rollback");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    const fileId = (await linkOf(w.scope, up.token))?.file_id ?? "";
    // The file's state as step 10a left it, read just before step 11 begins.
    let statusBefore: string | undefined;
    h.state.afterFilesChecked = async () => {
      statusBefore = await fileStatusOf(w.scope, fileId);
    };
    Object.assign(h.deps, {
      afterClaimed: () => {
        throw new Error("fault_after_claim");
      },
    });
    let answer: Answer;
    try {
      answer = await h.post(h.fileBody(w.scope, form, up.token));
    } finally {
      h.state.afterFilesChecked = undefined;
      Object.assign(h.deps, { afterClaimed: undefined });
    }
    expect(answer.status).toBe(500);
    expect(answer.text).not.toContain("fault_after_claim");
    expect((await rowsOf(w)).submissions).toBe(0);
    expect(await fileStatusOf(w.scope, fileId)).toBe(statusBefore);
    const link = await linkOf(w.scope, up.token);
    expect(link?.claimed_at ?? null).toBeNull();
    expect(link?.submission_id ?? null).toBeNull();
    // The token was not used up: a later submit with it saves.
    const retry = await h.post(h.fileBody(w.scope, form, up.token));
    expect(retry.status).toBe(201);
  });

  it("FU-47 two concurrent identical submits both get 201, one reference, one submission and one claim", async () => {
    reset();
    const { w, form } = await fileWorld("replay-race");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    const body = h.fileBody(w.scope, form, up.token);
    h.state.afterFilesChecked = barrier(2);
    h.store.calls.length = 0;
    let answers: Answer[] = [];
    try {
      answers = await Promise.all([h.post(body), h.post(body)]);
    } finally {
      h.state.afterFilesChecked = undefined;
    }
    expect(answers.map((answer) => answer.status)).toEqual([201, 201]);
    const references = answers.map((answer) => json<{ reference: string }>(answer).reference);
    expect(references[1]).toBe(references[0]);
    expect((await rowsOf(w)).submissions).toBe(1);
    const submission = await onlySubmissionId(w.scope);
    expect((await linkOf(w.scope, up.token))?.submission_id).toBe(submission);
    // Only the inserting request deletes the source; the replay deletes nothing (A20, step 13).
    expect(h.store.callsOf("delete").map((c) => c.args)).toEqual([{ key: up.key }]);
  });

  it("FU-75 a released token cannot be claimed again at step 11; the link and the file are unchanged", async () => {
    reset();
    const { w, form } = await fileWorld("released");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    const fileId = (await linkOf(w.scope, up.token))?.file_id ?? "";
    // Released after 10a: the link row is claimed with no submission. The file row is as 10a left it.
    let statusBefore: string | undefined;
    h.state.afterFilesChecked = async () => {
      await setLink(w.scope, up.token, { claimedAt: CLOCK });
      statusBefore = await fileStatusOf(w.scope, fileId);
    };
    const answer = await h.post(h.fileBody(w.scope, form, up.token));
    h.state.afterFilesChecked = undefined;
    expect(answer.status).toBe(422);
    expect(json(answer)).toEqual({ error: "invalid_answers", fields: [form.fileKey] });
    expect((await rowsOf(w)).submissions).toBe(0);
    expect(await fileStatusOf(w.scope, fileId)).toBe(statusBefore);
    expect((await linkOf(w.scope, up.token))?.submission_id ?? null).toBeNull();
  });

  /**
   * Two uploads, one for each file field of `form`, the first field's file with the larger id, so the
   * form's field order is the reverse of the id order. Ids are time-ordered (newId), so the second
   * field's upload is made first; a same-millisecond draw is made again (A19).
   */
  async function reversedPair(scope: Scope, form: TwoFileForm) {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const second = await h.uploadFile(scope, form, pdfBytes(), { fieldKey: form.secondFileKey });
      const first = await h.uploadFile(scope, form, pdfBytes(), { fieldKey: form.fileKey });
      const firstId = (await linkOf(scope, first.token))?.file_id ?? "";
      const secondId = (await linkOf(scope, second.token))?.file_id ?? "";
      if (firstId.localeCompare(secondId) > 0) {
        return { first, second, firstId, secondId };
      }
    }
    throw new Error("no reversed pair in 50 draws");
  }

  it("FU-37 two submissions with two files each claim in file-id order", async () => {
    reset();
    const w = await aWorld("claim-order");
    const form = await h.addTwoFileForm(w.scope, "Two files");
    const claimed: string[] = [];
    const restore = wrapFiles((service) => ({
      ...service,
      claimForAttach: (tx, scope, fileId, purpose) => {
        claimed.push(fileId);
        return service.claimForAttach(tx, scope, fileId, purpose);
      },
    }));
    try {
      for (let round = 0; round < 2; round += 1) {
        const pair = await reversedPair(w.scope, form);
        claimed.length = 0;
        const answer = await h.post({
          community: w.scope.communityId,
          form: form.slug,
          version: form.version,
          token: newId(),
          turnstile_token: "synthetic-token",
          under_18: false,
          answers: {
            [form.nameKey]: { first: "Sentinel", last: "Alpha" },
            [form.fileKey]: { upload: pair.first.token, name: "one.pdf" },
            [form.secondFileKey]: { upload: pair.second.token, name: "two.pdf" },
          },
        });
        expect(answer.status).toBe(201);
        // Ascending file id, whatever the order of the fields: the second field's file is smaller.
        expect(claimed).toEqual([pair.secondId, pair.firstId]);
      }
    } finally {
      restore();
    }
    expect((await rowsOf(w)).submissions).toBe(2);
  });

  it("FU-36 a token whose file changed between 10a and step 11 is refused", async () => {
    reset();
    const { w, form } = await fileWorld("file-id");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    const fileId = (await linkOf(w.scope, up.token))?.file_id ?? "";
    const other = await h.pendingFile(w.scope);
    let statusBefore: string | undefined;
    h.state.afterFilesChecked = async () => {
      statusBefore = await fileStatusOf(w.scope, fileId);
      await setLink(w.scope, up.token, { fileId: other });
    };
    const answer = await h.post(h.fileBody(w.scope, form, up.token));
    h.state.afterFilesChecked = undefined;
    expect(answer.status).toBe(422);
    expect(json(answer)).toEqual({ error: "invalid_answers", fields: [form.fileKey] });
    expect((await rowsOf(w)).submissions).toBe(0);
    // The claim rolled back: the file 10a checked is still only checked, and the token is unused.
    expect(statusBefore).toBe("checked");
    expect(await fileStatusOf(w.scope, fileId)).toBe("checked");
    expect((await linkOf(w.scope, up.token))?.submission_id ?? null).toBeNull();
  });

  it("FU-86 a step 11 statement timeout answers 503", async () => {
    reset();
    const { w, form } = await fileWorld("timeout-503");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    const body = h.fileBody(w.scope, form, up.token);
    const restore = wrapFiles((service) => ({
      ...service,
      // A statement cancelled by statement_timeout (SQLSTATE 57014), raised inside step 11.
      claimForAttach: () =>
        Promise.reject(
          Object.assign(new Error("canceling statement due to statement timeout"), {
            code: "57014",
          }),
        ),
    }));
    let timedOut: Answer;
    try {
      timedOut = await h.post(body);
    } finally {
      restore();
    }
    expect(timedOut.status).toBe(503);
    expect(json(timedOut)).toEqual({ error: "unavailable" });
    expect((await rowsOf(w)).submissions).toBe(0);
    expect((await linkOf(w.scope, up.token))?.claimed_at ?? null).toBeNull();
    // Safe to retry: the same body saves once step 11 runs to the end.
    const retry = await h.post(body);
    expect(retry.status).toBe(201);
    expect((await rowsOf(w)).submissions).toBe(1);
  });

  it("FU-86 the first statement of step 11 sets a 5 second statement timeout, transaction-local", async () => {
    reset();
    const { w, form } = await fileWorld("timeout");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    expect(STEP11_TIMEOUT_SQL).toBe("select set_config('statement_timeout', '5000', true)");
    const seen: string[] = [];
    const restore = recordStatements(seen);
    h.state.afterFilesChecked = () => {
      seen.length = 0;
    };
    let answer: Answer;
    try {
      answer = await h.post(h.fileBody(w.scope, form, up.token));
    } finally {
      restore();
      h.state.afterFilesChecked = undefined;
    }
    expect(answer.status).toBe(201);
    // The two statements withAppTransaction runs for the scope come first; then the step's own.
    expect(seen.slice(0, 2).every((text) => text.includes("'app."))).toBe(true);
    expect(seen[2]).toBe(STEP11_TIMEOUT_SQL);
  });

  // Task 17 (A20): the sealed file entries, the claims, the source delete and the sentinel sweep.
  // The file name in these tests is synthetic; the store and the rows are the harness's own.
  const SENTINEL_NAME = "SENTINEL-FU67-name.pdf";

  type FileRuledKeys = { name: string; choose: string; dob: string; file: string };
  type FileRuled = {
    slug: string;
    formId: string;
    versionId: string;
    version: number;
    keys: FileRuledKeys;
  };
  type SealedRow = {
    id: string;
    reference: string;
    is_minor: boolean;
    answers: Uint8Array | null;
    answers_restricted: Uint8Array | null;
    child_answers: Uint8Array | null;
    text: string;
  };

  /**
   * A form with a name, a choice, a date of birth shown only for choice "a", and one file field. The
   * file is shown only for choice "a" when `fileWhenA` is set; `fileClass` puts it in restricted.
   */
  async function fileRuled(
    w: World,
    options: { fileWhenA?: boolean; fileClass?: "confidential" | "restricted" } = {},
  ): Promise<FileRuled> {
    const keys: FileRuledKeys = { name: newId(), choose: newId(), dob: newId(), file: newId() };
    const showWhenA = { field: keys.choose, operator: "equals" as const, values: ["a"] };
    const definition: FormDefinition = {
      confirmationMessage: "Thank you. We have received your message.",
      fields: [
        { key: keys.name, type: "name", label: "Your name", required: true, width: "full" },
        {
          key: keys.choose,
          type: "radio",
          label: "Choose",
          required: false,
          width: "full",
          options: [
            { value: "a", label: "A" },
            { value: "b", label: "B" },
          ],
        },
        {
          key: keys.dob,
          type: "date",
          label: "Date of birth",
          required: false,
          width: "half",
          dateKind: "date_of_birth",
          visibleWhen: showWhenA,
        },
        {
          key: keys.file,
          type: "file",
          label: "Attachment",
          required: false,
          width: "full",
          ...(options.fileClass === undefined ? {} : { classification: options.fileClass }),
          ...(options.fileWhenA === true ? { visibleWhen: showWhenA } : {}),
        },
      ],
    };
    const forms = createFormsRepository({ sql: app as never, clock: h.clock });
    const created = await forms.createForm(w.scope, {
      actorUserId: newId(),
      title: "File ruled form",
      definition,
      settings: { saveContacts: false, confirmationFieldKey: null },
    });
    const published = await forms.publish(w.scope, {
      formId: created.id,
      expectedRowVersion: created.rowVersion,
    });
    return {
      slug: created.slug,
      formId: created.id,
      versionId: published.published?.id ?? "",
      version: published.published?.number ?? 1,
      keys,
    };
  }

  function asFileForm(r: FileRuled) {
    return {
      slug: r.slug,
      formId: r.formId,
      versionId: r.versionId,
      version: r.version,
      nameKey: r.keys.name,
      fileKey: r.keys.file,
    };
  }

  function fileRuledBody(
    w: World,
    r: FileRuled,
    answers: Record<string, unknown>,
    over: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      community: w.scope.communityId,
      form: r.slug,
      version: r.version,
      token: newId(),
      turnstile_token: "synthetic-token",
      under_18: false,
      answers: { [r.keys.name]: { first: "Sentinel", last: "Alpha" }, ...answers },
      ...over,
    };
  }

  /** The stored row of one reference, with its sealed bytes and the whole clear row as text. */
  async function sealedRowOf(scope: Scope, reference: string): Promise<SealedRow> {
    return withAppTransaction(app as never, scope, async (tx) => {
      const rows = await tx<SealedRow[]>`
        select s.id::text as id, s.reference, s.is_minor, s.answers, s.answers_restricted,
               s.child_answers, to_jsonb(s)::text as text
        from app.form_submissions s
        where s.reference = ${reference}`;
      const row = rows[0];
      if (row === undefined) {
        throw new Error("no submission row for the reference");
      }
      return row;
    });
  }

  /** Opens an adult's sealed object (the community key) the way the harness's sealer does. */
  async function openSealed(
    scope: Scope,
    row: SealedRow,
    label: string,
    bytes: Uint8Array | null,
  ): Promise<Record<string, unknown>> {
    if (bytes === null) {
      throw new Error("the object is not sealed on this row");
    }
    return withAppTransaction(app as never, scope, async (tx) => {
      const session = await h.sealer.openExisting(tx);
      if (session === null) {
        throw new Error("the community has no key");
      }
      const plain = await session.open({ label, rowId: row.id, bytes: new Uint8Array(bytes) });
      return JSON.parse(plain) as Record<string, unknown>;
    });
  }

  /** Opens a child's `child_answers` with the submission's own key, as the one View route does. */
  async function openChildSealed(scope: Scope, row: SealedRow): Promise<Record<string, unknown>> {
    if (row.child_answers === null) {
      throw new Error("a child's answers are not sealed on this row");
    }
    const bytes = new Uint8Array(row.child_answers);
    return withAppTransaction(app as never, scope, async (tx) => {
      const key = await readSubmissionKeyIn(tx, row.id);
      const session = await h.sealer.openExisting(tx);
      if (key === null || session === null) {
        throw new Error("the child's key is missing");
      }
      const plain = await session.openUnderSubmissionKey({
        submissionId: row.id,
        keyId: key.keyId,
        parentKeyId: key.parentKeyId,
        wrapped: key.wrapped,
        label: SEAL_LABELS.child,
        bytes,
      });
      return JSON.parse(plain) as Record<string, unknown>;
    });
  }

  it("FU-22 a file under_18 true with every date of birth hidden is sealed in child_answers only", async () => {
    reset();
    const w = await aWorld("file-child");
    const r = await fileRuled(w);
    const up = await h.uploadFile(w.scope, asFileForm(r), pdfBytes());
    const answer = await h.post(
      fileRuledBody(
        w,
        r,
        { [r.keys.choose]: "b", [r.keys.file]: { upload: up.token, name: "child-tax.pdf" } },
        { under_18: true },
      ),
    );
    expect(answer.status).toBe(201);
    const row = await sealedRowOf(w.scope, json<{ reference: string }>(answer).reference);
    expect(row.is_minor).toBe(true);
    expect(row.answers).toBeNull();
    expect(row.answers_restricted).toBeNull();
    const child = await openChildSealed(w.scope, row);
    expect(child[r.keys.file]).toEqual({
      name: "child-tax.pdf",
      type: "application/pdf",
      size: 2048,
    });
    expect(child).not.toHaveProperty(r.keys.dob);
  });

  it("FU-48 a hidden file field's token is ignored and stays unclaimed, and its file is not checked", async () => {
    reset();
    const w = await aWorld("hidden-file");
    const r = await fileRuled(w, { fileWhenA: true });
    const up = await h.uploadFile(w.scope, asFileForm(r), pdfBytes(), { fieldKey: r.keys.file });
    const answer = await h.post(
      fileRuledBody(w, r, {
        [r.keys.choose]: "b",
        [r.keys.file]: { upload: up.token, name: "hidden.pdf" },
      }),
    );
    expect(answer.status).toBe(201);
    const link = await linkOf(w.scope, up.token);
    expect(link?.claimed_at ?? null).toBeNull();
    expect(link?.submission_id ?? null).toBeNull();
    expect(await fileStatusOf(w.scope, link?.file_id ?? "")).toBe("pending");
    expect(h.store.objects.has(up.key)).toBe(true);
    const row = await sealedRowOf(w.scope, json<{ reference: string }>(answer).reference);
    const adult = await openSealed(w.scope, row, SEAL_LABELS.answers, row.answers);
    expect(adult).not.toHaveProperty(r.keys.file);
    expect(row.text).not.toContain("hidden.pdf");
  });

  it("FU-50 a child's file is claimed in the submission's transaction and sealed in child_answers only", async () => {
    reset();
    const { w, form } = await fileWorld("child-seal");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    const answer = await h.post(h.fileBody(w.scope, form, up.token, { under_18: true }));
    expect(answer.status).toBe(201);
    const row = await sealedRowOf(w.scope, json<{ reference: string }>(answer).reference);
    expect(row.is_minor).toBe(true);
    expect(row.answers).toBeNull();
    const child = await openChildSealed(w.scope, row);
    expect(child[form.fileKey]).toEqual({ name: "tax.pdf", type: "application/pdf", size: 2048 });
    const link = await linkOf(w.scope, up.token);
    expect(link?.submission_id).toBe(row.id);
    expect(link?.claimed_at).not.toBeNull();
    expect(row.text).not.toContain("tax.pdf");
  });

  it("FU-60 the sealed size is the verified object's size, not the size the upload declared", async () => {
    reset();
    const { w, form } = await fileWorld("true-values");
    // The upload declares 2,048 bytes; the object that arrives is 3,000 bytes, and that is what is sealed.
    const up = await h.uploadFile(w.scope, form, pdfBytes(3000), { declaredSize: 2048 });
    const answer = await h.post(h.fileBody(w.scope, form, up.token));
    expect(answer.status).toBe(201);
    const row = await sealedRowOf(w.scope, json<{ reference: string }>(answer).reference);
    const adult = await openSealed(w.scope, row, SEAL_LABELS.answers, row.answers);
    expect(adult[form.fileKey]).toEqual({ name: "tax.pdf", type: "application/pdf", size: 3000 });
  });

  it("FU-61 a restricted file field is sealed in answers_restricted and not in answers", async () => {
    reset();
    const w = await aWorld("restricted-file");
    const r = await fileRuled(w, { fileClass: "restricted" });
    const up = await h.uploadFile(w.scope, asFileForm(r), pdfBytes());
    const answer = await h.post(
      fileRuledBody(w, r, { [r.keys.file]: { upload: up.token, name: "restricted.pdf" } }),
    );
    expect(answer.status).toBe(201);
    const row = await sealedRowOf(w.scope, json<{ reference: string }>(answer).reference);
    const restricted = await openSealed(
      w.scope,
      row,
      SEAL_LABELS.restricted,
      row.answers_restricted,
    );
    expect(restricted[r.keys.file]).toEqual({
      name: "restricted.pdf",
      type: "application/pdf",
      size: 2048,
    });
    const confidential = await openSealed(w.scope, row, SEAL_LABELS.answers, row.answers);
    expect(confidential).not.toHaveProperty(r.keys.file);
  });

  it("FU-A26-H1 a timed-out first submit that wakes after the retry was saved leaves the saved file alone", async () => {
    reset();
    const { w, form } = await fileWorld("late-first");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    const body = h.fileBody(w.scope, form, up.token);
    // The first request stalls in its S3 copy and its 20 second budget runs out (503).
    let wake: () => void = () => undefined;
    const stalled = new Promise<void>((resolve) => (wake = resolve));
    let reached: () => void = () => undefined;
    const atCopy = new Promise<void>((resolve) => (reached = resolve));
    const realCopy = h.store.copy.bind(h.store);
    let copies = 0;
    h.store.copy = async (input) => {
      copies += 1;
      if (copies === 1) {
        reached();
        await stalled;
        throw new Error("synthetic_copy_timeout");
      }
      return realCopy(input);
    };
    let background: Promise<unknown> = Promise.resolve();
    h.state.withDeadline = async (_ms, work) => {
      background = work().catch(() => undefined);
      await atCopy;
      throw new Error("deadline_exceeded");
    };
    try {
      expect((await h.post(body)).status).toBe(503);
      h.state.withDeadline = undefined;
      expect((await h.post(body)).status).toBe(201);
      const fileId = (await linkOf(w.scope, up.token))?.file_id ?? "";
      expect(await fileStatusOf(w.scope, fileId)).toBe("ready");
      wake();
      await background;
      const after = {
        status: await fileStatusOf(w.scope, fileId),
        link: (await linkOf(w.scope, up.token))?.file_id,
        object: h.store.objects.has(fileKey(w.scope, fileId)),
      };
      expect(after).toEqual({ status: "ready", link: fileId, object: true });
    } finally {
      h.state.withDeadline = undefined;
      h.store.copy = realCopy;
    }
  });

  it("FU-73 the uploads/ copy is deleted after a successful submit and the files/ copy is kept", async () => {
    reset();
    const { w, form } = await fileWorld("source-delete");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    h.store.calls.length = 0;
    const answer = await h.post(h.fileBody(w.scope, form, up.token));
    expect(answer.status).toBe(201);
    const fileId = (await linkOf(w.scope, up.token))?.file_id ?? "";
    expect(h.store.objects.has(up.key)).toBe(false);
    expect(h.store.objects.has(fileKey(w.scope, fileId))).toBe(true);
    expect(h.store.callsOf("delete").map((c) => c.args)).toEqual([{ key: up.key }]);
  });

  /**
   * Every place a file name could leak, as text: the logs, the answer body, the store's calls and keys,
   * the submission row's clear columns, the file's link row and the audit rows. Each entry is searched.
   */
  async function sentinelSweep(
    scope: Scope,
    answer: { readonly text: string },
    token: string,
  ): Promise<string[]> {
    const link = await withAppTransaction(app as never, scope, async (tx) => {
      const rows = await tx<{ text: string }[]>`
        select to_jsonb(l)::text as text from app.form_submission_files l where l.id = ${token}::uuid`;
      return rows[0]?.text ?? "";
    });
    const audit = await direct<
      { text: string }[]
    >`select to_jsonb(a)::text as text from app.audit_events a`;
    return [
      JSON.stringify(h.logs),
      JSON.stringify(h.deferredLogs),
      JSON.stringify(h.fileLogger.events),
      answer.text,
      ...h.store.calls.map((c) => JSON.stringify(c)),
      ...[...h.store.objects.keys()],
      ...(await h.submissionRows(scope)).map((r) => r.text),
      link,
      ...audit.map((r) => r.text),
    ];
  }

  it("FU-67 a sentinel file name is in no log line, error body, audit row, clear column or store key, even when the source delete fails", async () => {
    reset();
    const { w, form } = await fileWorld("sentinel");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    const body = h.fileBody(
      w.scope,
      form,
      up.token,
      {},
      {
        [form.fileKey]: { upload: up.token, name: SENTINEL_NAME },
      },
    );
    // The source delete fails after the commit: the answer is still 201 and the failure is logged by class.
    h.store.calls.length = 0;
    h.store.failOn.add("delete");
    let answer: Answer;
    try {
      answer = await h.post(body);
    } finally {
      h.store.failOn.delete("delete");
    }
    expect(answer.status).toBe(201);
    expect(h.logs.some((l) => l.message === "forms_upload_source_failed")).toBe(true);
    // The name is there, sealed, so the sweep below is not vacuous.
    const row = await sealedRowOf(w.scope, json<{ reference: string }>(answer).reference);
    const adult = await openSealed(w.scope, row, SEAL_LABELS.answers, row.answers);
    expect(adult[form.fileKey]).toEqual({
      name: SENTINEL_NAME,
      type: "application/pdf",
      size: 2048,
    });
    for (const text of await sentinelSweep(w.scope, answer, up.token)) {
      expect(text).not.toContain(SENTINEL_NAME);
    }
  });

  it("FU-67 a child's sentinel file name is in no log line, error body, audit row, clear column or store key", async () => {
    reset();
    const { w, form } = await fileWorld("sentinel-child");
    const up = await h.uploadFile(w.scope, form, pdfBytes());
    const body = h.fileBody(
      w.scope,
      form,
      up.token,
      { under_18: true },
      {
        [form.fileKey]: { upload: up.token, name: SENTINEL_NAME },
      },
    );
    // The same failing source delete as the adult test: the answer is 201 and the failure is logged by class.
    h.store.calls.length = 0;
    h.store.failOn.add("delete");
    let answer: Answer;
    try {
      answer = await h.post(body);
    } finally {
      h.store.failOn.delete("delete");
    }
    expect(answer.status).toBe(201);
    expect(h.logs.some((l) => l.message === "forms_upload_source_failed")).toBe(true);
    // The name is there, sealed in child_answers, so the sweep below is not vacuous.
    const row = await sealedRowOf(w.scope, json<{ reference: string }>(answer).reference);
    expect(row.is_minor).toBe(true);
    expect(row.answers).toBeNull();
    const child = await openChildSealed(w.scope, row);
    expect(child[form.fileKey]).toEqual({
      name: SENTINEL_NAME,
      type: "application/pdf",
      size: 2048,
    });
    for (const text of await sentinelSweep(w.scope, answer, up.token)) {
      expect(text).not.toContain(SENTINEL_NAME);
    }
  });

  it("a submit that races a delete of the form answers as for a form that is not there (ADR 0056)", async () => {
    reset();
    const w = await aWorld("delrace");
    const unknown = await h.post(h.body(w, { form: "no-such-form" }));
    const { answer } = await whileDeleting(w.scope, w.formId, () => h.post(h.body(w)));
    expect(answer.status).toBe(404);
    expect(answer.text).toBe(unknown.text);
    expect((await rowsOf(w)).submissions).toBe(0);
  });

  /** Starts `work` while another connection is deleting the form, and commits once it waits. */
  async function whileDeleting<T>(
    scope: { orgId: string },
    formId: string,
    work: () => Promise<T>,
  ): Promise<{ answer: T }> {
    let commit!: () => void;
    const committing = new Promise<void>((resolve) => (commit = resolve));
    let reached!: () => void;
    const deleted = new Promise<void>((resolve) => (reached = resolve));
    const deleting = direct.begin(async (tx) => {
      await tx`
        update app.forms set deleted_at = now(), deleted_by = ${newId()}::uuid
        where org_id = ${scope.orgId}::uuid and id = ${formId}::uuid
      `;
      reached();
      await committing;
    });
    await deleted;
    const answer = work();
    for (let tries = 0; ; tries += 1) {
      const waiting = await app`
        select 1 from pg_stat_activity
        where datname = current_database() and usename = 'app' and wait_event_type = 'Lock'
      `;
      if (waiting.length > 0) {
        break;
      }
      expect(tries, "the request waits on the form row").toBeLessThan(150);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    commit();
    await deleting;
    return { answer: await answer };
  }
});
