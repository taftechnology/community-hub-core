import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { suspendCommunity } from "@community-hub/tenancy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { TARGET_STEPS } from "./public-submit-kit.js";
import {
  CLOCK,
  OTHER_ORIGIN,
  createHarness,
  type Answer,
  type AppSql,
  type Harness,
  type PlatformSql,
  type TracerRecord,
  type World,
} from "./test-support/forms-public-harness.js";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);
const PORT = 18642;

type Runtime = { productOnlyUrl: string; passwords: { app: string; platform: string } };
const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
const roleUrl = (role: "app" | "platform") =>
  `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;

/** What a caller can see of an answer: the status, the exact bytes and every header it can compare. */
function seen(answer: Answer) {
  return {
    status: answer.status,
    body: answer.text,
    headers: [...answer.headers.entries()]
      .filter(([name]) => !["date", "x-request-id", "content-length"].includes(name))
      .sort(),
  };
}

type Cause = {
  name: string;
  community: string;
  form: string;
  version: number;
  origin?: string;
};

describe("public forms answer uniformity", { timeout: 120_000 }, () => {
  let app: AppSql;
  let platform: PlatformSql;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let h: Harness;
  const causes: Cause[] = [];
  let good: World;

  beforeAll(async () => {
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    await applyProductMigrations(direct);
    app = createPlaintextAppSql(roleUrl("app")) as unknown as AppSql;
    platform = createPlaintextPlatformSql(roleUrl("platform")) as unknown as PlatformSql;
    h = createHarness({ app, platform, kms: createLocalKmsPort(), port: PORT });
    await h.start();

    good = await h.newWorld("good");
    const cause = (name: string, world: World, over: Partial<Cause> = {}) =>
      causes.push({
        name,
        community: world.scope.communityId,
        form: world.slug,
        version: world.version,
        ...over,
      });

    causes.push({
      name: "unknown community",
      community: newId(),
      form: good.slug,
      version: good.version,
    });
    cause("community without module.forms", await h.newWorld("unent", { entitled: false }));
    const suspended = await h.newWorld("susp");
    const done = await suspendCommunity(platform as never, {
      communityId: suspended.scope.communityId,
      reason: "other",
      operatorUserId: newId(),
      now: CLOCK,
    });
    expect(done.ok).toBe(true);
    cause("suspended", suspended);
    cause("billing read-only", await h.newWorld("ro", { billing: "read_only" }));
    cause("unknown slug", good, { form: "no-such-form" });
    for (const stage of ["draft", "inactive", "archived"] as const) {
      const made = await h.addForm(good.scope, good.keys, `Cause ${stage}`, stage);
      cause(stage, good, { form: made.slug, version: made.version });
    }
    const forced = await h.addForm(good.scope, good.keys, "Cause forced", "draft");
    await direct`update app.forms set status = 'active' where id = ${forced.formId}::uuid`;
    cause("active with no published version", good, { form: forced.slug, version: 1 });
    cause("origin not allowed", good, { origin: OTHER_ORIGIN });
    const other = await h.newWorld("other");
    cause("a slug that belongs to another community", good, { form: other.slug });
  });

  afterAll(async () => {
    await h?.stop();
    await app?.end({ timeout: 1 });
    await platform?.end({ timeout: 1 });
    await direct?.end({ timeout: 1 });
  });

  async function trace(run: () => Promise<Answer>) {
    const records: TracerRecord[] = [];
    h.state.tracer = records;
    try {
      return { answer: await run(), records };
    } finally {
      h.state.tracer = undefined;
    }
  }

  const submitFor = (cause: Cause) => () =>
    h.post(
      {
        ...h.body(good),
        community: cause.community,
        form: cause.form,
        version: cause.version,
      },
      cause.origin === undefined ? {} : { origin: cause.origin },
    );

  const readFor = (cause: Cause) => () =>
    h.get(cause.community, cause.form, cause.origin === undefined ? {} : { origin: cause.origin });

  it("lists eleven causes", () => {
    expect(causes).toHaveLength(11);
  });

  it("gives the identical bare 404, bytes and header set, for every not-available cause on submit and on read (pin 32)", async () => {
    for (const make of [submitFor, readFor]) {
      const answers = [];
      for (const cause of causes) {
        h.resetCounters();
        answers.push({ name: cause.name, answer: seen(await make(cause)()) });
      }
      const first = answers[0];
      expect(first?.answer.status).toBe(404);
      expect(first?.answer.body).toBe("");
      for (const { name, answer } of answers) {
        expect(answer, name).toEqual(first?.answer);
      }
    }
  });

  it("runs the same ordered steps with the same statement counts for every cause, and for a good target (pin 31)", async () => {
    // One untraced pass first, so every cause meets the same warm caches whichever test ran before.
    for (const make of [submitFor, readFor]) {
      for (const cause of causes) {
        await make(cause)();
      }
    }
    const outcomes: { name: string; records: TracerRecord[] }[] = [];
    for (const make of [submitFor, readFor]) {
      for (const cause of causes) {
        const { records } = await trace(make(cause));
        outcomes.push({ name: cause.name, records });
      }
    }
    const reference = outcomes[0]?.records ?? [];
    expect(reference.map((r) => r.step)).toEqual([...TARGET_STEPS]);
    for (const { name, records } of outcomes) {
      expect(records, name).toEqual(reference);
    }
    // A request that finds its target runs the very same steps (a later minute: the community's
    // limiter windows are the injected clock's).
    h.state.offsetMs += 3_600_000;
    const found = await trace(() => h.post(h.body(good)));
    expect(found.answer.status).toBe(201);
    expect(found.records.map((r) => r.step)).toEqual([...TARGET_STEPS]);
  });

  it("asks both billing read-only and suspension every time, so a read-only and a suspended community cost the same (pin 106)", async () => {
    const readOnly = causes.find((c) => c.name === "billing read-only");
    const suspended = causes.find((c) => c.name === "suspended");
    expect(readOnly).toBeDefined();
    expect(suspended).toBeDefined();
    const a = await trace(submitFor(readOnly as Cause));
    const b = await trace(submitFor(suspended as Cause));
    expect(a.records.map((r) => r.step)).toContain("read_only");
    expect(a.records.map((r) => r.step)).toContain("suspended");
    expect(a.records).toEqual(b.records);
    expect(seen(a.answer)).toEqual(seen(b.answer));
  });

  it(
    "gives the same 201 bytes and headers whether the address is new, held or its contact work fails (pins 64 and 67)",
    { timeout: 20_000 },
    async () => {
      const email = `sentinel.${newId().slice(-8)}@example.org`;
      const shape = (answer: Answer) => {
        const view = seen(answer);
        return { ...view, body: view.body.replace(/\d{8}-[A-Z0-9]{6}/, "REFERENCE") };
      };
      h.state.offsetMs += 7_200_000;
      const send = () =>
        h.post(h.body(good, {}, { [good.keys.email]: email }), {
          origin: "https://parish.example.org",
        });
      const fresh = shape(await send());
      // A held address: the contact work is still pending when the answer arrives.
      let release: () => void = () => undefined;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      h.state.contact = () => pending;
      const held = shape(await send());
      release();
      h.state.contact = () => Promise.reject(new Error("contact failed"));
      const failing = shape(await send());
      h.state.contact = () => Promise.resolve();
      expect(fresh.status).toBe(201);
      expect(held).toEqual(fresh);
      expect(failing).toEqual(fresh);
      await h.settle();
    },
  );
});
