import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { publicFormUploadResponse } from "@community-hub/contracts/forms";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { createFilesService } from "@community-hub/files";
import {
  CapturingLogger,
  FakeObjectStore,
  FakePublicFileCdn,
} from "@community-hub/files/test-support";
import { createFormsRepository, type FormDefinition } from "@community-hub/forms";
import { suspendCommunity } from "@community-hub/tenancy";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { startServer } from "./server.js";
import { formsUploadRoutes, type FormsUploadDeps, type UploadStep } from "./forms-upload-routes.js";
import {
  API_HOSTNAME,
  CLOCK,
  IP_SENTINEL,
  ORIGIN,
  OTHER_ORIGIN,
  createHarness,
  envFor,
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
const SUBMIT_PORT = 18661;
const UPLOAD_PORT = 18662;
const HOUR_MS = 60 * 60 * 1000;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const ALL_UUIDS = new RegExp(UUID.source, "g");
const ACTOR = newId();
const CONTENT_TYPES = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/plain",
  "text/csv",
];
const REFUSED_TYPES = [
  "image/svg+xml",
  "application/zip",
  "application/x-rar-compressed",
  "audio/mpeg",
  "video/mp4",
];

type Runtime = { productOnlyUrl: string; passwords: { app: string; platform: string } };
type Scope = { orgId: string; communityId: string };
type Direct = ReturnType<typeof createPlaintextDirectSql>;
type Runtimes = { app: AppSql; platform: PlatformSql };

const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
const roleUrl = (role: "app" | "platform") =>
  `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;

/** What a caller can see of an answer: status, exact bytes and every header it can compare. */
function seen(answer: Answer) {
  return {
    status: answer.status,
    body: answer.text,
    headers: [...answer.headers.entries()]
      .filter(([name]) => !["date", "x-request-id", "content-length"].includes(name))
      .sort(),
  };
}

// Counts statements run inside a transaction, so a store call made inside one is caught.
let openTransactions = 0;
function trackTransactions(sql: AppSql): AppSql {
  return new Proxy(sql, {
    get(target, property) {
      if (property === "begin") {
        return (...args: unknown[]) => {
          openTransactions += 1;
          const begin = (target as unknown as { begin: (...a: unknown[]) => Promise<unknown> })
            .begin;
          return begin.apply(target, args).finally(() => {
            openTransactions -= 1;
          });
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function"
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as unknown as AppSql;
}

/** Records the store deletes and whether a transaction was open at each one. */
class SpyStore extends FakeObjectStore {
  readonly deletesInTransaction: number[] = [];
  override delete(key: string): Promise<void> {
    this.deletesInTransaction.push(openTransactions);
    return super.delete(key);
  }
}

describe("public form upload route", { timeout: 300_000 }, () => {
  let runtimes: Runtimes;
  let direct: Direct;
  let h: Harness;
  let store: SpyStore;
  const cdn = new FakePublicFileCdn();
  const logger = new CapturingLogger();
  const uploads = { enabled: true, filesAvailable: true };
  /** The input of each createUpload call the route makes, as the files service receives it. */
  const createInputs: unknown[] = [];
  const steps: UploadStep[] = [];
  const uploadLogs: { message: string; fields: unknown }[] = [];
  const limiterHits: { scope: string; rule: string }[] = [];
  let hook: ((step: UploadStep) => void) | undefined;
  let good: World;
  let upload: {
    slug: string;
    formId: string;
    versionId: string;
    version: number;
    fileKey: string;
    textKey: string;
  };

  function deps(): FormsUploadDeps {
    const submitDeps = h.deps;
    return {
      checkout: (role, run) =>
        run(role === "platform" ? runtimes.platform : trackTransactions(runtimes.app)) as never,
      now: () => h.now(),
      apiHostname: API_HOSTNAME,
      log: (message, fields) => {
        uploadLogs.push({ message, fields });
      },
      ...(submitDeps.guardLog === undefined ? {} : { guardLog: submitDeps.guardLog }),
      get config() {
        return h.deps.config;
      },
      verifyTurnstile: submitDeps.verifyTurnstile,
      get uploadsEnabled() {
        return uploads.enabled;
      },
      get files() {
        if (!uploads.filesAvailable) {
          return undefined;
        }
        return (sql: unknown) => {
          const service = createFilesService({
            sql: sql as never,
            store,
            cdn,
            logger,
            now: () => h.now(),
          });
          return {
            ...service,
            createUpload(...args: Parameters<typeof service.createUpload>) {
              createInputs.push(args[2]);
              return service.createUpload(...args);
            },
          };
        };
      },
      ports: (sql) => {
        const real = submitDeps.ports(sql);
        return {
          submissions: real.submissions,
          limiter: {
            hit: (scope, rule, key) => {
              limiterHits.push({ scope: scope.communityId, rule: rule.name });
              return real.limiter.hit(scope, rule, key);
            },
          },
        };
      },
      ...(submitDeps.tracer === undefined ? {} : { tracer: submitDeps.tracer }),
      observe: (step) => {
        steps.push(step);
        hook?.(step);
      },
    };
  }

  let server: ReturnType<typeof startServer> | undefined;
  const uploadBase = `http://127.0.0.1:${UPLOAD_PORT}`;

  async function post(
    body: unknown,
    headers: Record<string, string> = {},
    raw?: string,
  ): Promise<Answer> {
    const response = await fetch(`${uploadBase}/v1/public/forms/uploads`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": API_HOSTNAME,
        "x-community-hub-client-ip": IP_SENTINEL,
        ...headers,
      },
      body: raw ?? JSON.stringify(body),
    });
    return { status: response.status, text: await response.text(), headers: response.headers };
  }

  /** A distinct address per call, so the per-address limit never answers for a test's own uploads. */
  let addressCounter = 0;
  function freshAddress(): Record<string, string> {
    addressCounter += 1;
    return {
      "x-community-hub-client-ip": `198.18.${(addressCounter >> 8) & 255}.${addressCounter & 255}`,
    };
  }

  /** A published form with one file field, one of them inside a section, and one text field. */
  async function uploadForm(scope: Scope, title: string): Promise<typeof upload> {
    const forms = createFormsRepository({ sql: runtimes.app as never, clock: h.clock });
    const fileKey = newId();
    const textKey = newId();
    const definition: FormDefinition = {
      confirmationMessage: "Thank you.",
      fields: [
        { key: textKey, type: "text", label: "Subject", required: false, width: "full" },
        { key: fileKey, type: "file", label: "Attachment", required: false, width: "full" },
      ] as never,
    };
    const created = await forms.createForm(scope, {
      actorUserId: ACTOR,
      title,
      definition,
      settings: { saveContacts: false, confirmationFieldKey: null },
    });
    const published = await forms.publish(scope, {
      formId: created.id,
      expectedRowVersion: created.rowVersion,
    });
    return {
      slug: created.slug,
      formId: published.id,
      versionId: published.published?.id ?? "",
      version: published.published?.number ?? 1,
      fileKey,
      textKey,
    };
  }

  /** A published form whose file field and text field both sit inside one section. */
  async function sectionForm(scope: Scope, title: string): Promise<typeof upload> {
    const forms = createFormsRepository({ sql: runtimes.app as never, clock: h.clock });
    const sectionKey = newId();
    const fileKey = newId();
    const textKey = newId();
    const definition: FormDefinition = {
      confirmationMessage: "Thank you.",
      fields: [
        {
          key: sectionKey,
          type: "section",
          label: "Documents",
          fields: [
            { key: textKey, type: "text", label: "Note", required: false, width: "full" },
            { key: fileKey, type: "file", label: "Scan", required: false, width: "full" },
          ],
        },
      ] as never,
    };
    const created = await forms.createForm(scope, {
      actorUserId: ACTOR,
      title,
      definition,
      settings: { saveContacts: false, confirmationFieldKey: null },
    });
    const published = await forms.publish(scope, {
      formId: created.id,
      expectedRowVersion: created.rowVersion,
    });
    return {
      slug: created.slug,
      formId: published.id,
      versionId: published.published?.id ?? "",
      version: published.published?.number ?? 1,
      fileKey,
      textKey,
    };
  }

  function bodyFor(
    target: { scope: Scope } | { communityId: string },
    form: { slug: string; version: number; fileKey: string },
    over: Record<string, unknown> = {},
  ): Record<string, unknown> {
    const communityId = "communityId" in target ? target.communityId : target.scope.communityId;
    return {
      community: communityId,
      form: form.slug,
      version: form.version,
      field: form.fileKey,
      content_type: "application/pdf",
      size: 2048,
      turnstile_token: "synthetic-token",
      ...over,
    };
  }

  async function rowCounts(scope: Scope): Promise<{ files: number; links: number }> {
    return withAppTransaction(runtimes.app as never, scope, async (tx) => {
      const files = await tx<{ n: string }[]>`select count(*)::text as n from app.files`;
      const links = await tx<
        { n: string }[]
      >`select count(*)::text as n from app.form_submission_files`;
      return { files: Number(files[0]?.n ?? 0), links: Number(links[0]?.n ?? 0) };
    });
  }

  /** Uploads for a community, one address each, all expected to answer 200. */
  async function fill(scope: Scope, form: typeof upload, count: number): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      const answer = await post(bodyFor({ scope }, form), freshAddress());
      expect(answer.status, answer.text).toBe(200);
    }
  }

  beforeAll(async () => {
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    await applyProductMigrations(direct);
    runtimes = {
      app: createPlaintextAppSql(roleUrl("app")) as unknown as AppSql,
      platform: createPlaintextPlatformSql(roleUrl("platform")) as unknown as PlatformSql,
    };
    h = createHarness({
      app: runtimes.app,
      platform: runtimes.platform,
      kms: createLocalKmsPort(),
      port: SUBMIT_PORT,
    });
    await h.start();
    store = new SpyStore();
    server = startServer({ env: envFor(UPLOAD_PORT), routes: formsUploadRoutes(deps()) });
    await new Promise<void>((resolve, reject) => {
      if (server?.listening) {
        resolve();
        return;
      }
      server?.once("listening", () => resolve());
      server?.once("error", reject);
    });
    good = await h.newWorld("good");
    upload = await uploadForm(good.scope, `Uploads ${good.scope.orgId.slice(-6)}`);
  }, 120_000);

  afterAll(async () => {
    const closing = server;
    if (closing !== undefined) {
      await new Promise<void>((resolve) => {
        closing.closeAllConnections?.();
        closing.close(() => resolve());
      });
    }
    await h?.stop();
    await runtimes?.app.end({ timeout: 1 });
    await runtimes?.platform.end({ timeout: 1 });
    await direct?.end({ timeout: 1 });
  });

  beforeEach(() => {
    store.calls.length = 0;
    store.deletesInTransaction.length = 0;
    steps.length = 0;
    uploadLogs.length = 0;
    limiterHits.length = 0;
    createInputs.length = 0;
    hook = undefined;
    uploads.enabled = true;
    uploads.filesAvailable = true;
    h.state.turnstile = "passed";
    h.state.turnstileSecret = "synthetic-secret-value";
    h.state.limiterKey = new Uint8Array(32).fill(9);
    h.state.offsetMs = 0;
    h.resetCounters();
  });

  // ---- Step 1: the request shape, before any configuration is read -------------------------

  it("FU-25 a request not on the API hostname is a bare 404, and a non-JSON or unreadable body is refused before anything runs", async () => {
    const body = bodyFor({ scope: good.scope }, upload);
    const wrongHost = await post(body, { "x-community-hub-hostname": "other.example.test" });
    expect(wrongHost.status).toBe(404);
    expect(wrongHost.text).toBe("");
    const notJson = await post(body, { "content-type": "text/plain" });
    expect(notJson.status).toBe(415);
    const unreadable = await post({}, {}, "{ not json");
    expect(unreadable.status).toBe(400);
    expect(JSON.parse(unreadable.text)).toEqual({ error: "invalid", fields: [] });
    const extra = await post({ ...body, name: "tax.pdf" });
    expect(extra.status).toBe(400);
    expect(JSON.parse(extra.text)).toEqual({ error: "invalid", fields: [] });
    const badSize = await post({ ...body, size: 0 });
    expect(JSON.parse(badSize.text)).toEqual({ error: "invalid", fields: ["size"] });
    expect(h.calls.turnstile).toBe(0);
    expect(steps).toEqual([]);
    expect(store.calls).toEqual([]);
  });

  // ---- Step 2: configuration before the Origin syntax (pin 25) -----------------------------

  it("FU-25 the flag off answers 503 before the Origin is read, so a malformed Origin gets 503, not 404", async () => {
    uploads.enabled = false;
    const answer = await post(bodyFor({ scope: good.scope }, upload), {
      origin: "not a origin",
    });
    expect(answer.status).toBe(503);
    expect(JSON.parse(answer.text)).toEqual({ error: "unavailable" });
    expect(h.calls.turnstile).toBe(0);
    expect(steps).toEqual([]);
  });

  it("FU-25 a missing secret, a missing or short key and a missing client address each answer 503 before Turnstile is called or anything is counted", async () => {
    const body = bodyFor({ scope: good.scope }, upload);
    h.state.turnstileSecret = undefined;
    expect((await post(body, freshAddress())).status).toBe(503);
    h.state.turnstileSecret = "synthetic-secret-value";
    h.state.limiterKey = undefined;
    expect((await post(body, freshAddress())).status).toBe(503);
    h.state.limiterKey = new Uint8Array(8).fill(9);
    expect((await post(body, freshAddress())).status).toBe(503);
    h.state.limiterKey = new Uint8Array(32).fill(9);
    expect((await post(body, { "x-community-hub-client-ip": "" })).status).toBe(503);
    expect(h.calls.turnstile).toBe(0);
    expect(limiterHits).toEqual([]);
    expect(steps).toEqual([]);
  });

  it("FU-25 with configuration proven, a malformed Origin is a bare 404 and nothing after it runs", async () => {
    const answer = await post(bodyFor({ scope: good.scope }, upload), {
      origin: "ftp://x.example.org",
    });
    expect(answer.status).toBe(404);
    expect(answer.text).toBe("");
    expect(h.calls.turnstile).toBe(0);
    expect(steps).toEqual([]);
  });

  // ---- Step 3: Turnstile before any database work (pin 26) --------------------------------

  it("FU-26 a refused Turnstile answers 403 and writes nothing, not even a rate-limit count", async () => {
    const before = await rowCounts(good.scope);
    h.state.turnstile = "failed";
    const answer = await post(bodyFor({ scope: good.scope }, upload), freshAddress());
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.text)).toEqual({ error: "turnstile_failed" });
    expect(h.calls.turnstile).toBe(1);
    expect(steps).toEqual([]);
    expect(store.calls).toEqual([]);
    expect(limiterHits).toEqual([]);
    expect(await rowCounts(good.scope)).toEqual(before);
  });

  it("FU-26 an unavailable Turnstile answers 503 and writes nothing", async () => {
    const before = await rowCounts(good.scope);
    h.state.turnstile = "unavailable";
    const answer = await post(bodyFor({ scope: good.scope }, upload), freshAddress());
    expect(answer.status).toBe(503);
    expect(h.calls.turnstile).toBe(1);
    expect(steps).toEqual([]);
    expect(await rowCounts(good.scope)).toEqual(before);
  });

  // ---- Step 4: one uniform answer for every cause (pin 27) and the Origin rule (pin 28) ----

  it("FU-27 every not-available cause gives the same bytes, headers, tracer steps and statement counts as submit", async () => {
    const other = await h.newWorld("other");
    const unentitled = await h.newWorld("unent", { entitled: false });
    const suspended = await h.newWorld("susp");
    const done = await suspendCommunity(runtimes.platform as never, {
      communityId: suspended.scope.communityId,
      reason: "other",
      operatorUserId: newId(),
      now: CLOCK,
    });
    expect(done.ok).toBe(true);
    const readOnly = await h.newWorld("ro", { billing: "read_only" });
    const inactive = await h.addForm(good.scope, good.keys, "Cause inactive", "inactive");
    const archived = await h.addForm(good.scope, good.keys, "Cause archived", "archived");
    const draft = await h.addForm(good.scope, good.keys, "Cause draft", "draft");
    const forced = await h.addForm(good.scope, good.keys, "Cause forced", "draft");
    await direct`update app.forms set status = 'active' where id = ${forced.formId}::uuid`;
    const causes: {
      name: string;
      community: string;
      form: string;
      version: number;
      origin?: string;
    }[] = [
      { name: "unknown community", community: newId(), form: upload.slug, version: upload.version },
      {
        name: "no module.forms",
        community: unentitled.scope.communityId,
        form: unentitled.slug,
        version: unentitled.version,
      },
      {
        name: "suspended",
        community: suspended.scope.communityId,
        form: suspended.slug,
        version: suspended.version,
      },
      {
        name: "billing read-only",
        community: readOnly.scope.communityId,
        form: readOnly.slug,
        version: readOnly.version,
      },
      {
        name: "unknown slug",
        community: good.scope.communityId,
        form: "no-such-form",
        version: upload.version,
      },
      {
        name: "inactive",
        community: good.scope.communityId,
        form: inactive.slug,
        version: inactive.version,
      },
      {
        name: "archived",
        community: good.scope.communityId,
        form: archived.slug,
        version: archived.version,
      },
      { name: "draft", community: good.scope.communityId, form: draft.slug, version: 1 },
      {
        name: "active with no published version",
        community: good.scope.communityId,
        form: forced.slug,
        version: 1,
      },
      {
        name: "origin not allowed",
        community: good.scope.communityId,
        form: upload.slug,
        version: upload.version,
        origin: OTHER_ORIGIN,
      },
      {
        name: "another community's slug",
        community: good.scope.communityId,
        form: other.slug,
        version: other.version,
      },
    ];
    // One untraced pass first, so each cause meets the same warm entitlement cache for both routes.
    for (const cause of causes) {
      const originHeader = cause.origin === undefined ? {} : { origin: cause.origin };
      await h.post(
        { ...h.body(good), community: cause.community, form: cause.form, version: cause.version },
        { ...originHeader, ...freshAddress() },
      );
      await post(
        {
          community: cause.community,
          form: cause.form,
          version: cause.version,
          field: upload.fileKey,
          content_type: "application/pdf",
          size: 2048,
          turnstile_token: "synthetic-token",
        },
        { ...originHeader, ...freshAddress() },
      );
    }
    for (const cause of causes) {
      const submitRecords: TracerRecord[] = [];
      const uploadRecords: TracerRecord[] = [];
      const originHeader = cause.origin === undefined ? {} : { origin: cause.origin };
      h.state.tracer = submitRecords;
      const submitted = await h.post(
        {
          ...h.body(good),
          community: cause.community,
          form: cause.form,
          version: cause.version,
        },
        { ...originHeader, ...freshAddress() },
      );
      h.state.tracer = uploadRecords;
      const uploaded = await post(
        {
          community: cause.community,
          form: cause.form,
          version: cause.version,
          field: upload.fileKey,
          content_type: "application/pdf",
          size: 2048,
          turnstile_token: "synthetic-token",
        },
        { ...originHeader, ...freshAddress() },
      );
      h.state.tracer = undefined;
      expect(submitted.status, cause.name).toBe(404);
      expect(seen(uploaded), cause.name).toEqual(seen(submitted));
      expect(uploadRecords, cause.name).toEqual(submitRecords);
    }
    expect(steps).toEqual([]);
    expect(store.calls).toEqual([]);
  });

  it("FU-28 an Origin outside the community's addresses writes nothing, and a request with no Origin follows the submit rule", async () => {
    const before = await rowCounts(good.scope);
    const refused = await post(bodyFor({ scope: good.scope }, upload), {
      origin: OTHER_ORIGIN,
      ...freshAddress(),
    });
    expect(refused.status).toBe(404);
    expect(refused.text).toBe("");
    expect(store.calls).toEqual([]);
    expect(await rowCounts(good.scope)).toEqual(before);

    const allowed = await post(bodyFor({ scope: good.scope }, upload), {
      origin: ORIGIN,
      ...freshAddress(),
    });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(allowed.headers.get("vary")).toBe("origin");
    expect(allowed.headers.get("cache-control")).toBe("no-store");

    const noOrigin = await post(bodyFor({ scope: good.scope }, upload), freshAddress());
    expect(noOrigin.status).toBe(200);
    expect(noOrigin.headers.get("access-control-allow-origin")).toBeNull();
    expect(noOrigin.headers.get("cache-control")).toBe("no-store");
  });

  // ---- Step 5: the rate limit, counted only when a community was found (pin 29) -----------

  it("FU-29 the eleventh upload in a minute from one address and community gives 429 with retry-after 60", async () => {
    const address = { "x-community-hub-client-ip": "198.19.0.1" };
    for (let i = 0; i < 10; i += 1) {
      expect((await post(bodyFor({ scope: good.scope }, upload), address)).status).toBe(200);
    }
    const limited = await post(bodyFor({ scope: good.scope }, upload), address);
    expect(limited.status).toBe(429);
    expect(JSON.parse(limited.text)).toEqual({ error: "rate_limited" });
    expect(limited.headers.get("retry-after")).toBe("60");
  });

  it("FU-29 the limit is not counted for a community that was not found", async () => {
    const unknown = newId();
    for (let i = 0; i < 15; i += 1) {
      const answer = await post(bodyFor({ communityId: unknown }, upload), {
        "x-community-hub-client-ip": "198.19.0.2",
      });
      expect(answer.status).toBe(404);
    }
    expect(limiterHits.filter((hit) => hit.scope === unknown)).toEqual([]);
    expect(limiterHits.filter((hit) => hit.rule === "forms.upload").length).toBe(0);
  });

  it("FU-A27-L3 a known community with an unknown form slug counts one forms.upload hit and answers the same 404", async () => {
    const answer = await post(
      bodyFor({ scope: good.scope }, { ...upload, slug: `no-such-form-${newId().slice(0, 8)}` }),
      freshAddress(),
    );
    expect(answer.status).toBe(404);
    expect(
      limiterHits.filter(
        (hit) => hit.scope === good.scope.communityId && hit.rule === "forms.upload",
      ),
    ).toHaveLength(1);
  });

  it("FU-25 with the flag on and no files service, the answer is 503 before anything is counted", async () => {
    uploads.filesAvailable = false;
    try {
      const answer = await post(bodyFor({ scope: good.scope }, upload), freshAddress());
      expect(answer.status).toBe(503);
      expect(JSON.parse(answer.text)).toEqual({ error: "unavailable" });
    } finally {
      uploads.filesAvailable = true;
    }
    expect(limiterHits).toEqual([]);
    expect(steps).toEqual([]);
  });

  // ---- Step 6: the version, the field and the declared type (pin 30) ----------------------

  it("FU-30 a version that is not the published one is 409 form_changed and writes nothing", async () => {
    const before = await rowCounts(good.scope);
    const answer = await post(
      bodyFor({ scope: good.scope }, upload, { version: upload.version + 1 }),
      freshAddress(),
    );
    expect(answer.status).toBe(409);
    expect(JSON.parse(answer.text)).toEqual({ error: "form_changed" });
    expect(await rowCounts(good.scope)).toEqual(before);
  });

  it("FU-30 a field that is not a file field is 400 naming the field, and an unknown field is the same", async () => {
    const text = await post(
      bodyFor({ scope: good.scope }, upload, { field: upload.textKey }),
      freshAddress(),
    );
    expect(text.status).toBe(400);
    expect(JSON.parse(text.text)).toEqual({ error: "invalid", fields: ["field"] });
    const unknown = await post(
      bodyFor({ scope: good.scope }, upload, { field: newId() }),
      freshAddress(),
    );
    expect(unknown.status).toBe(400);
    expect(JSON.parse(unknown.text)).toEqual({ error: "invalid", fields: ["field"] });
    expect(steps).toEqual([]);
  });

  it("FU-30 a file field inside a section is accepted at the upload step, and a non-file field inside a section is 400", async () => {
    const nested = await sectionForm(good.scope, "Nested form");
    const file = await post(
      bodyFor({ scope: good.scope }, nested, { field: nested.fileKey }),
      freshAddress(),
    );
    expect(file.status, file.text).toBe(200);
    const text = await post(
      bodyFor({ scope: good.scope }, nested, { field: nested.textKey }),
      freshAddress(),
    );
    expect(text.status).toBe(400);
    expect(JSON.parse(text.text)).toEqual({ error: "invalid", fields: ["field"] });
  });

  it("FU-30 the 409 form_changed answer carries the CORS headers of an allowed origin", async () => {
    const answer = await post(
      bodyFor({ scope: good.scope }, upload, { version: upload.version + 1 }),
      { origin: ORIGIN, ...freshAddress() },
    );
    expect(answer.status).toBe(409);
    expect(JSON.parse(answer.text)).toEqual({ error: "form_changed" });
    expect(answer.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(answer.headers.get("vary")).toBe("origin");
  });

  it("FU-30 a size of 0 or over 10 MiB is a 400 naming the size", async () => {
    for (const size of [0, 10_485_761]) {
      const answer = await post(bodyFor({ scope: good.scope }, upload, { size }), freshAddress());
      expect(answer.status, String(size)).toBe(400);
      expect(JSON.parse(answer.text)).toEqual({ error: "invalid", fields: ["size"] });
    }
    expect(steps).toEqual([]);
  });

  // ---- Step 7: release, then the cap (pins 31 and 32) -------------------------------------

  it("FU-31 the release runs before the cap is counted, and the upload then creates and links in that order", async () => {
    const answer = await post(bodyFor({ scope: good.scope }, upload), freshAddress());
    expect(answer.status).toBe(200);
    expect(steps).toEqual(["release", "count", "create", "link"]);
  });

  it("FU-31 at 100 live unclaimed uploads the community answers 503, another community is not counted, and the count excludes other communities", async () => {
    const full = await h.newWorld("cap");
    const fullForm = await uploadForm(full.scope, "Cap form");
    await fill(full.scope, fullForm, 100);
    const refused = await post(bodyFor({ scope: full.scope }, fullForm), freshAddress());
    expect(refused.status).toBe(503);
    expect(JSON.parse(refused.text)).toEqual({ error: "unavailable" });

    const neighbour = await h.newWorld("neighbour");
    const neighbourForm = await uploadForm(neighbour.scope, "Neighbour form");
    const allowed = await post(bodyFor({ scope: neighbour.scope }, neighbourForm), freshAddress());
    expect(allowed.status).toBe(200);
  });

  it("FU-32 an expired token frees its slot at 3,600 seconds exactly: one second before, the cap still holds", async () => {
    const capped = await h.newWorld("expiry");
    const cappedForm = await uploadForm(capped.scope, "Expiry form");
    await fill(capped.scope, cappedForm, 100);
    h.state.offsetMs = HOUR_MS - 1_000;
    expect((await post(bodyFor({ scope: capped.scope }, cappedForm), freshAddress())).status).toBe(
      503,
    );
    h.state.offsetMs = HOUR_MS;
    const freed = await post(bodyFor({ scope: capped.scope }, cappedForm), freshAddress());
    expect(freed.status).toBe(200);
    const answer = publicFormUploadResponse.parse(JSON.parse(freed.text));
    // The token is issued at the advanced instant, so its life runs from there.
    expect("expires_at" in answer && answer.expires_at).toBe(
      new Date(h.now().getTime() + HOUR_MS).toISOString(),
    );
  });

  // ---- Step 8: two short transactions, the token, and the failure of the second (pin 33) ---

  it("FU-33 with 200 stale rows, one request handles at most 50 and no store delete runs inside an open transaction", async () => {
    const stale = await h.newWorld("stale");
    const staleForm = await uploadForm(stale.scope, "Stale form");
    const expired = new Date(CLOCK.getTime() - 1_000);
    await withAppTransaction(runtimes.app as never, stale.scope, async (tx) => {
      for (let i = 0; i < 200; i += 1) {
        const fileId = newId();
        await tx`
          insert into app.files (org_id, community_id, id, purpose, content_type, size_bytes, status, object_key, created_by, created_at, updated_at)
          values (${stale.scope.orgId}, ${stale.scope.communityId}, ${fileId}, 'form_attachment', 'application/pdf', 10, 'pending', ${`stale-${fileId}`}, null, ${CLOCK}, ${CLOCK})
        `;
        await tx`
          insert into app.form_submission_files
            (org_id, community_id, id, form_id, version_id, field_key, file_id, submission_id, created_at, expires_at, claimed_at)
          values
            (${stale.scope.orgId}, ${stale.scope.communityId}, ${newId()}, ${staleForm.formId}, ${staleForm.versionId}, ${staleForm.fileKey}, ${fileId}, null, ${CLOCK}, ${expired}, null)
        `;
      }
    });
    const answer = await post(bodyFor({ scope: stale.scope }, staleForm), freshAddress());
    expect(answer.status).toBe(200);
    // A file's object key ends in its file id (uploads/<org>/<community>/<id>), so the last UUID in
    // each key names the file. Several deletes can name one file: count the distinct ids.
    const filesDeleted = () =>
      new Set(
        store.callsOf("delete").map((call) => {
          const ids = String((call.args as { key: string }).key).match(ALL_UUIDS);
          return ids?.at(-1);
        }),
      ).size;
    expect(filesDeleted()).toBe(50);
    expect(store.deletesInTransaction.every((open) => open === 0)).toBe(true);
    const second = await post(bodyFor({ scope: stale.scope }, staleForm), freshAddress());
    expect(second.status).toBe(200);
    expect(filesDeleted()).toBe(100);
  });

  it("FU-33 the upload route creates with sweep: false", async () => {
    const swept = await h.newWorld("swept");
    const sweptForm = await uploadForm(swept.scope, "Swept form");
    const answer = await post(bodyFor({ scope: swept.scope }, sweptForm), freshAddress());
    expect(answer.status).toBe(200);
    expect(createInputs).toEqual([
      { purpose: "form_attachment", contentType: "application/pdf", size: 2048, sweep: false },
    ]);
  });

  it("FU-33 a failed second transaction answers 503 and leaves the pending file row for the sweep, with no link", async () => {
    const orphan = await h.newWorld("orphan");
    const orphanForm = await uploadForm(orphan.scope, "Orphan form");
    const before = await rowCounts(orphan.scope);
    hook = (step) => {
      if (step === "link") {
        throw new Error("synthetic link failure");
      }
    };
    const answer = await post(bodyFor({ scope: orphan.scope }, orphanForm), freshAddress());
    hook = undefined;
    expect(answer.status).toBe(503);
    expect(JSON.parse(answer.text)).toEqual({ error: "unavailable" });
    const after = await rowCounts(orphan.scope);
    expect(after.files).toBe(before.files + 1);
    expect(after.links).toBe(before.links);
  });

  it("an upload that races a delete of the form answers as for a missing form and leaves no file behind (ADR 0056)", async () => {
    const raced = await h.newWorld("delraceup");
    const racedForm = await uploadForm(raced.scope, "Raced upload form");
    const body = bodyFor({ scope: raced.scope }, racedForm);
    const unknown = await post({ ...body, form: "no-such-form" }, freshAddress());
    let commit!: () => void;
    const committing = new Promise<void>((resolve) => (commit = resolve));
    let reached!: () => void;
    const deleted = new Promise<void>((resolve) => (reached = resolve));
    const deleting = direct.begin(async (tx) => {
      await tx`
        update app.forms set deleted_at = now(), deleted_by = ${ACTOR}::uuid
        where id = ${racedForm.formId}::uuid
      `;
      reached();
      await committing;
    });
    await deleted;
    const answering = post(body, freshAddress());
    for (let tries = 0; ; tries += 1) {
      const waiting = await runtimes.app`
        select 1 from pg_stat_activity
        where datname = current_database() and usename = 'app' and wait_event_type = 'Lock'
      `;
      if (waiting.length > 0) {
        break;
      }
      expect(tries, "the upload waits on the form row").toBeLessThan(150);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    commit();
    await deleting;
    const answer = await answering;
    expect(seen(answer)).toEqual(seen(unknown));
    const files = await direct<{ status: string }[]>`
      select status from app.files where community_id = ${raced.scope.communityId}::uuid
    `;
    expect(files.map((file) => file.status)).toEqual(["discarded"]);
    const links = await direct`
      select 1 from app.form_submission_files where community_id = ${raced.scope.communityId}::uuid
    `;
    expect(links).toHaveLength(0);
  });

  it("FU-33 a failed release is best effort: the upload still answers 200", async () => {
    hook = (step) => {
      if (step === "release") {
        throw new Error("synthetic release failure");
      }
    };
    const answer = await post(bodyFor({ scope: good.scope }, upload), freshAddress());
    hook = undefined;
    expect(answer.status).toBe(200);
    expect(steps).toEqual(["release", "count", "create", "link"]);
  });

  // ---- The content types at the upload step (pin 41), and the answer (pin 85) -------------

  it("FU-41 each of the eleven declared types is accepted and svg, zip, rar, mp3 and mp4 are refused at this step", async () => {
    expect(CONTENT_TYPES).toHaveLength(11);
    for (const contentType of CONTENT_TYPES) {
      const answer = await post(
        bodyFor({ scope: good.scope }, upload, { content_type: contentType }),
        freshAddress(),
      );
      expect(answer.status, contentType).toBe(200);
    }
    for (const contentType of REFUSED_TYPES) {
      const answer = await post(
        bodyFor({ scope: good.scope }, upload, { content_type: contentType }),
        freshAddress(),
      );
      expect(answer.status, contentType).toBe(400);
      expect(JSON.parse(answer.text)).toEqual({ error: "invalid", fields: ["content_type"] });
    }
  });

  it("FU-85 the token is a version 4 UUID from randomUUID, a new one each time, and the answer carries no-store and the allowed origin", async () => {
    const first = await post(bodyFor({ scope: good.scope }, upload), {
      origin: ORIGIN,
      ...freshAddress(),
    });
    const second = await post(bodyFor({ scope: good.scope }, upload), {
      origin: ORIGIN,
      ...freshAddress(),
    });
    expect(first.status).toBe(200);
    const one = publicFormUploadResponse.parse(JSON.parse(first.text));
    const two = publicFormUploadResponse.parse(JSON.parse(second.text));
    if (!("upload" in one) || !("upload" in two)) {
      throw new Error("expected an answer");
    }
    expect(one.upload).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(one.upload).not.toBe(two.upload);
    expect(one.post.url.length).toBeGreaterThan(0);
  });

  it("FU-A27-M2 the token row is bound to the requested form, version and field, the new file, the community and the organisation, with no submission", async () => {
    const answer = await post(bodyFor({ scope: good.scope }, upload), freshAddress());
    expect(answer.status).toBe(200);
    const parsed = publicFormUploadResponse.parse(JSON.parse(answer.text));
    if (!("upload" in parsed)) {
      throw new Error("expected an answer");
    }
    const rows = await withAppTransaction(
      runtimes.app as never,
      good.scope,
      (tx) => tx<
        {
          org_id: string;
          community_id: string;
          form_id: string;
          version_id: string;
          field_key: string;
          file_id: string;
          submission_id: string | null;
        }[]
      >`
      select org_id::text, community_id::text, form_id::text, version_id::text,
        field_key::text, file_id::text, submission_id::text
      from app.form_submission_files where id = ${parsed.upload}::uuid
    `,
    );
    expect(rows).toEqual([
      {
        org_id: good.scope.orgId,
        community_id: good.scope.communityId,
        form_id: upload.formId,
        version_id: upload.versionId,
        field_key: upload.fileKey,
        file_id: expect.any(String),
        submission_id: null,
      },
    ]);
    const fileId = rows[0]?.file_id;
    const files = await withAppTransaction(
      runtimes.app as never,
      good.scope,
      (tx) => tx<{ purpose: string; status: string }[]>`
      select purpose, status from app.files where id = ${fileId ?? ""}::uuid
    `,
    );
    expect(files).toEqual([{ purpose: "form_attachment", status: "pending" }]);
  });

  // ---- The sentinel sweep: the address, the community and the form stay out of the logs ---

  it("FU-25 no log line carries the client address, the community or the form", async () => {
    const answer = await post(bodyFor({ scope: good.scope }, upload), { origin: ORIGIN });
    expect(answer.status).toBe(200);
    const text = JSON.stringify(uploadLogs);
    expect(text).not.toContain(IP_SENTINEL);
    expect(text).not.toContain(good.scope.communityId);
    expect(text).not.toContain(upload.slug);
    expect(JSON.stringify(logger.events)).not.toContain(IP_SENTINEL);
  });
});
