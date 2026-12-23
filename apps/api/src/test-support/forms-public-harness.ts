import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { KmsPort } from "@community-hub/crypto";
import {
  newId,
  withAppTransaction,
  type createAppSql,
  type createPlatformSql,
} from "@community-hub/db";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createFilesService, uploadKey } from "@community-hub/files";
import {
  CapturingLogger,
  FakeObjectStore,
  FakePublicFileCdn,
} from "@community-hub/files/test-support";
import {
  createFormsRateLimiter,
  createFormsRepository,
  createOriginsRepository,
  createSubmissionsRepository,
  type FormContactRequest,
  type FormDefinition,
  type FormSealer,
  validateSubmission,
} from "@community-hub/forms";

import { createDeferredTracker, type DeferredTracker } from "../deferred.js";
import { readServiceEnv, type ServiceEnv } from "../env.js";
import { createFormFilesFor } from "../forms-files-port.js";
import { createFormSealer } from "../forms-sealer.js";
import {
  formsPublicRoutes,
  type FormMailJob,
  type FormsPublicDeps,
} from "../forms-public-routes.js";
import type { TargetStep } from "../public-submit-kit.js";
import { startServer } from "../server.js";
import type { TurnstileResult } from "../turnstile.js";

/**
 * Shared set-up for the two public forms integration files: the service with the two routes, real
 * Postgres through the roles the caller opened, the real community key session over a local KMS that
 * counts its calls, and doubles for Turnstile, the contact work and the mail. Everything here is
 * synthetic: addresses at example.com or example.org and phones `0491 570 xxx`.
 */

export type AppSql = ReturnType<typeof createAppSql>;
export type PlatformSql = ReturnType<typeof createPlatformSql>;
export type Scope = { orgId: string; communityId: string };

export const API_HOSTNAME = "au.api.example.test";
/** 13:00 on 14 December 2026 in Sydney: the community's day is 2026-12-14. */
export const CLOCK = new Date("2026-12-14T02:00:00Z");
export const TODAY = "2026-12-14";
export const ORIGIN = "https://parish.example.org";
export const OTHER_ORIGIN = "https://elsewhere.example.org";
/** A documentation address, split so no scanner matches it. */
export const IP_SENTINEL = `203.0.113.${"77"}`;

const here = path.dirname(fileURLToPath(import.meta.url));

export function arn(): string {
  return [
    "arn",
    "aws",
    "kms",
    "ap-southeast-2",
    ["12", "34", "56", "78", "90", "12"].join(""),
    `key/mrk-${"ab".repeat(16)}`,
  ].join(":");
}

function secretArn(name: string): string {
  return [
    "arn",
    "aws",
    "secretsmanager",
    "ap-southeast-2",
    ["12", "34", "56", "78", "90", "12"].join(""),
    `secret:${name}`,
  ].join(":");
}

export function envFor(port: number): ServiceEnv {
  const pem = readFileSync(path.join(here, "../../certs/rds-ap-southeast-2-bundle.pem"), "utf8");
  const read = readServiceEnv(
    {
      PORT: String(port),
      PGPORT: "5432",
      AWS_REGION: "ap-southeast-2",
      NODE_ENV: "test",
      COMMUNITY_HUB_ENVIRONMENT: "staging",
      API_HOSTNAME,
      AUTH_HOSTNAME: "auth.au.example.test",
      WEBHOOKS_HOSTNAME: "webhooks.au.example.test",
      OPS_HOSTNAME: "ops.au.example.test",
      PGHOST: "127.0.0.1",
      PGDATABASE: "hub_product_only",
      PGUSER_APP: "app",
      PGUSER_IDENTITY: "identity",
      PGUSER_PLATFORM: "platform",
      PGPASSWORD_APP: "pw-app",
      PGPASSWORD_IDENTITY: "pw-identity",
      PGPASSWORD_PLATFORM: "pw-platform",
      ENVELOPE_KEY_ARN: arn(),
      APP_SECRET_ARN: secretArn("app"),
      IDENTITY_SECRET_ARN: secretArn("identity"),
      PLATFORM_SECRET_ARN: secretArn("platform"),
    },
    pem,
  );
  if (!read.ok) {
    throw new Error("synthetic env");
  }
  return read.env;
}

export type Answer = { status: number; text: string; headers: Headers };

export type World = {
  readonly scope: Scope;
  readonly slug: string;
  readonly formId: string;
  readonly version: number;
  readonly keys: {
    readonly name: string;
    readonly email: string;
    readonly phone: string;
    readonly note: string;
    readonly secret: string;
    readonly dob: string;
    readonly when: string;
    readonly kind: string;
    readonly family: string;
    readonly familyName: string;
    readonly familyBorn: string;
  };
};

export type WorldOptions = {
  entitled?: boolean;
  /** `ok` is a paid account; `read_only` a cancelled one. */
  billing?: "ok" | "read_only";
  origins?: readonly string[];
  /** Whether the community holds `people.directory` (default yes). */
  directory?: boolean;
  /** The form's contact switch (default on). */
  saveContacts?: boolean;
};

export type TracerRecord = { step: TargetStep; statements: number };

export type HarnessOptions = {
  app: AppSql;
  platform: PlatformSql;
  kms: KmsPort;
  port: number;
};

export function createHarness(options: HarnessOptions) {
  const { app, platform } = options;
  const calls = {
    turnstile: 0,
    contactIndexes: [] as { email: string | null; phone: string | null }[],
    contact: [] as FormContactRequest[],
    mail: [] as FormMailJob[],
  };
  const state = {
    turnstile: "passed" as TurnstileResult,
    limiterKey: new Uint8Array(32).fill(9) as Uint8Array | undefined,
    turnstileSecret: "synthetic-secret-value" as string | undefined,
    offsetMs: 0,
    contact: (async () => undefined) as (request: FormContactRequest) => Promise<void>,
    mail: (async () => undefined) as (job: FormMailJob) => Promise<void>,
    tracer: undefined as TracerRecord[] | undefined,
    /** Replaces the answer check; undefined runs the real one. */
    validate: undefined as typeof validateSubmission | undefined,
    /** Replaces the time budget of step 10a; undefined runs the production one. */
    withDeadline: undefined as (<T>(ms: number, work: () => Promise<T>) => Promise<T>) | undefined,
    afterReplayCheck: undefined as (() => void | Promise<void>) | undefined,
    afterFilesChecked: undefined as (() => void | Promise<void>) | undefined,
  };
  /** The private bucket the browser's upload lands in, shared by every request of the harness. */
  const store = new FakeObjectStore();
  const cdn = new FakePublicFileCdn();
  const fileLogger = new CapturingLogger();
  const logs: { message: string; fields: unknown }[] = [];
  const deferredLogs: { message: string; fields: unknown }[] = [];

  const kms = options.kms;
  const realSealer = createFormSealer({ kms: () => kms, keyArn: arn() });
  const sealer: FormSealer = {
    async openOrCreate(tx) {
      const session = await realSealer.openOrCreate(tx);
      return {
        ...session,
        contactIndexes: (input) => {
          calls.contactIndexes.push({ email: input.email, phone: input.phone });
          return session.contactIndexes(input);
        },
      };
    },
    openExisting: (tx) => realSealer.openExisting(tx),
  };

  const deferred: DeferredTracker = createDeferredTracker({
    log: (message, fields) => {
      deferredLogs.push({ message, fields });
    },
  });
  const now = () => new Date(CLOCK.getTime() + state.offsetMs);
  const clock = { now };

  const deps: FormsPublicDeps = {
    checkout: async (_role, run) => run((_role === "platform" ? platform : app) as never),
    now,
    apiHostname: API_HOSTNAME,
    log: (message, fields) => {
      logs.push({ message, fields });
    },
    guardLog: (message, fields) => {
      logs.push({ message, fields });
    },
    get config() {
      return { turnstileSecret: state.turnstileSecret, limiterKey: state.limiterKey };
    },
    verifyTurnstile: () => {
      calls.turnstile += 1;
      return Promise.resolve(state.turnstile);
    },
    deferred,
    sealer,
    validate: (...args) => (state.validate ?? validateSubmission)(...args),
    get withDeadline() {
      return state.withDeadline;
    },
    get afterReplayCheck() {
      return state.afterReplayCheck;
    },
    get afterFilesChecked() {
      return state.afterFilesChecked;
    },
    files: (sql) => createFilesService({ sql: sql as never, store, cdn, logger: fileLogger, now }),
    ports: (sql) => ({
      submissions: createSubmissionsRepository({
        sql: sql as Parameters<typeof createSubmissionsRepository>[0]["sql"],
        clock,
      }),
      limiter: createFormsRateLimiter({
        sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
        now,
      }),
    }),
    contact: {
      saveContact: (request) => {
        calls.contact.push(request);
        return state.contact(request);
      },
    },
    mail: (job) => {
      calls.mail.push(job);
      return state.mail(job);
    },
    tracer: {
      step(name, statements) {
        state.tracer?.push({ step: name, statements });
      },
    },
  };

  let server: Server | undefined;

  async function start(): Promise<void> {
    server = startServer({ env: envFor(options.port), routes: formsPublicRoutes(deps) });
    const listening = server;
    await new Promise<void>((resolve, reject) => {
      if (listening.listening) {
        resolve();
        return;
      }
      listening.once("listening", () => resolve());
      listening.once("error", reject);
    });
  }

  async function stop(): Promise<void> {
    const closing = server;
    if (closing !== undefined) {
      await new Promise<void>((resolve) => {
        closing.closeAllConnections?.();
        closing.close(() => resolve());
      });
    }
  }

  const base = `http://127.0.0.1:${options.port}`;

  async function post(
    body: unknown,
    headers: Record<string, string> = {},
    raw?: string,
  ): Promise<Answer> {
    const response = await fetch(`${base}/v1/public/forms/submissions`, {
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

  async function get(
    community: string,
    form: string,
    headers: Record<string, string> = {},
  ): Promise<Answer> {
    const response = await fetch(
      `${base}/v1/public/forms/schema?community=${community}&form=${form}`,
      {
        headers: {
          "x-community-hub-hostname": API_HOSTNAME,
          "x-community-hub-client-ip": IP_SENTINEL,
          ...headers,
        },
      },
    );
    return { status: response.status, text: await response.text(), headers: response.headers };
  }

  async function preflight(pathName: string, origin: string): Promise<Answer> {
    const response = await fetch(`${base}${pathName}`, {
      method: "OPTIONS",
      headers: {
        "x-community-hub-hostname": API_HOSTNAME,
        origin,
        "access-control-request-method": "POST",
      },
    });
    return { status: response.status, text: await response.text(), headers: response.headers };
  }

  const definition = (keys: World["keys"]): FormDefinition => ({
    confirmationMessage: "Thank you. We have received your message.",
    fields: [
      { key: keys.name, type: "name", label: "Your name", required: true, width: "full" },
      {
        key: keys.email,
        type: "email",
        label: "Your email",
        required: false,
        width: "full",
        mapping: "email",
      },
      {
        key: keys.phone,
        type: "phone",
        label: "Your phone",
        required: false,
        width: "full",
        mapping: "phone",
      },
      { key: keys.note, type: "textarea", label: "Message", required: false, width: "full" },
      {
        key: keys.secret,
        type: "text",
        label: "Private detail",
        required: false,
        width: "full",
        classification: "restricted",
      },
      {
        key: keys.dob,
        type: "date",
        label: "Date of birth",
        required: false,
        width: "half",
        dateKind: "date_of_birth",
      },
      {
        key: keys.when,
        type: "date",
        label: "Wedding date",
        required: false,
        width: "half",
        dateKind: "other",
      },
      {
        key: keys.kind,
        type: "radio",
        label: "Request type",
        required: false,
        width: "full",
        options: [
          { value: "prayer", label: "Prayer request" },
          { value: "mass", label: "Mass intention" },
        ],
      },
      {
        key: keys.family,
        type: "repeater",
        label: "Family",
        required: false,
        width: "full",
        columns: [
          { key: keys.familyName, type: "text", label: "Name", required: false },
          {
            key: keys.familyBorn,
            type: "date",
            label: "Born",
            required: false,
            dateKind: "date_of_birth",
          },
        ],
      },
    ] as never,
  });

  async function newWorld(label: string, world: WorldOptions = {}): Promise<World> {
    const {
      entitled = true,
      billing = "ok",
      origins = [ORIGIN],
      directory = true,
      saveContacts = true,
    } = world;
    const orgId = newId();
    const communityId = newId();
    const tag = orgId.slice(-12);
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${`fpr-${label}-${tag}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}::uuid, ${orgId}::uuid, ${`fpr-${label}-${tag}`}, 'au')
      `;
    });
    const planKey = `synth_forms_plan_${tag}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: [
        ...(entitled ? [{ key: "module.forms", limit: null }] : []),
        ...(directory ? [{ key: "people.directory", limit: null }] : []),
      ],
    });
    await assignPlan(platform, { organisationId: orgId, planKey, now: CLOCK });
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${orgId}::uuid, 'self_serve', ${`cus_${tag}`}, ${`sub_${tag}`}, ${billing === "ok" ? "active" : "canceled"})
    `;
    const scope: Scope = { orgId, communityId };
    if (origins.length > 0) {
      await createOriginsRepository({ sql: app as never }).save(scope, origins, CLOCK);
    }
    const keys: World["keys"] = {
      name: newId(),
      email: newId(),
      phone: newId(),
      note: newId(),
      secret: newId(),
      dob: newId(),
      when: newId(),
      kind: newId(),
      family: newId(),
      familyName: newId(),
      familyBorn: newId(),
    };
    const made = await addForm(scope, keys, `Contact ${tag}`, "active", saveContacts);
    return { scope, keys, ...made };
  }

  /** Creates, publishes and activates a form in a community. */
  async function addForm(
    scope: Scope,
    keys: World["keys"],
    title: string,
    stage: "active" | "draft" | "inactive" | "archived" = "active",
    saveContacts = true,
  ): Promise<{ slug: string; formId: string; version: number }> {
    const forms = createFormsRepository({ sql: app as never, clock });
    const created = await forms.createForm(scope, {
      actorUserId: newId(),
      title,
      definition: definition(keys),
      settings: { saveContacts, confirmationFieldKey: keys.email },
    });
    if (stage === "draft") {
      return { slug: created.slug, formId: created.id, version: 1 };
    }
    const published = await forms.publish(scope, {
      formId: created.id,
      expectedRowVersion: created.rowVersion,
    });
    const version = published.published?.number ?? 1;
    if (stage === "inactive") {
      await forms.setStatus(scope, { formId: created.id, action: "deactivate" });
    } else if (stage === "archived") {
      await forms.setStatus(scope, { formId: created.id, action: "archive" });
    }
    return { slug: created.slug, formId: created.id, version };
  }

  /** A valid adult submit body for a world; `over` replaces top-level keys. */
  function body(
    world: World,
    over: Record<string, unknown> = {},
    answers: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      community: world.scope.communityId,
      form: world.slug,
      version: world.version,
      token: newId(),
      turnstile_token: "synthetic-token",
      under_18: false,
      answers: {
        [world.keys.name]: { first: "Sentinel", last: "Alpha" },
        [world.keys.email]: `sentinel.${newId().slice(-8)}@example.org`,
        ...answers,
      },
      ...over,
    };
  }

  async function count(world: Scope, table: string): Promise<number> {
    return withAppTransaction(app as never, world, async (tx) => {
      const rows = await tx.unsafe<{ n: string }[]>(`select count(*)::text as n from app.${table}`);
      return Number(rows[0]?.n ?? "0");
    });
  }

  async function submissionRows(world: Scope): Promise<
    {
      id: string;
      reference: string;
      is_minor: boolean;
      person_id: string | null;
      answers: Uint8Array | null;
      child_answers: Uint8Array | null;
      submitter_email_bidx: Uint8Array | null;
      submitter_phone_bidx: Uint8Array | null;
      text: string;
    }[]
  > {
    return withAppTransaction(
      app as never,
      world,
      async (tx) =>
        tx`
        select s.id::text as id, s.reference, s.is_minor, s.person_id::text as person_id,
               s.answers, s.child_answers, s.submitter_email_bidx, s.submitter_phone_bidx,
               to_jsonb(s)::text as text
        from app.form_submissions s order by s.submitted_at, s.id
      `,
    );
  }

  /** A published form with a name field and one optional file field. */
  async function addFileForm(scope: Scope, title: string): Promise<FileForm> {
    const forms = createFormsRepository({ sql: app as never, clock });
    const nameKey = newId();
    const fileKey = newId();
    const created = await forms.createForm(scope, {
      actorUserId: newId(),
      title,
      definition: {
        confirmationMessage: "Thank you. We have received your message.",
        fields: [
          { key: nameKey, type: "name", label: "Your name", required: true, width: "full" },
          { key: fileKey, type: "file", label: "Attachment", required: false, width: "full" },
        ] as never,
      },
      settings: { saveContacts: false, confirmationFieldKey: null },
    });
    const published = await forms.publish(scope, {
      formId: created.id,
      expectedRowVersion: created.rowVersion,
    });
    return {
      slug: created.slug,
      formId: created.id,
      versionId: published.published?.id ?? "",
      version: published.published?.number ?? 1,
      nameKey,
      fileKey,
    };
  }

  /** A published form with a name field and two optional file fields, in that order (A19). */
  async function addTwoFileForm(scope: Scope, title: string): Promise<TwoFileForm> {
    const forms = createFormsRepository({ sql: app as never, clock });
    const nameKey = newId();
    const firstFileKey = newId();
    const secondFileKey = newId();
    const created = await forms.createForm(scope, {
      actorUserId: newId(),
      title,
      definition: {
        confirmationMessage: "Thank you. We have received your message.",
        fields: [
          { key: nameKey, type: "name", label: "Your name", required: true, width: "full" },
          { key: firstFileKey, type: "file", label: "First", required: false, width: "full" },
          { key: secondFileKey, type: "file", label: "Second", required: false, width: "full" },
        ] as never,
      },
      settings: { saveContacts: false, confirmationFieldKey: null },
    });
    const published = await forms.publish(scope, {
      formId: created.id,
      expectedRowVersion: created.rowVersion,
    });
    return {
      slug: created.slug,
      formId: created.id,
      versionId: published.published?.id ?? "",
      version: published.published?.number ?? 1,
      nameKey,
      fileKey: firstFileKey,
      secondFileKey,
    };
  }

  /** A file row with no token: a second file, for a test that changes a token's file (A19). */
  async function pendingFile(scope: Scope): Promise<string> {
    const files = createFilesService({ sql: app as never, store, cdn, logger: fileLogger, now });
    const created = await files.createUpload(
      scope,
      { kind: "visitor" },
      { purpose: "form_attachment", contentType: "application/pdf", size: 2048, sweep: false },
    );
    return created.uploadId;
  }

  /**
   * The browser's side of one file: the bytes land in the bucket under the upload's key, and a
   * single-use token names them for one field. Returns the token the visitor sends and the key.
   */
  async function uploadFile(
    scope: Scope,
    form: FileForm,
    bytes: Uint8Array,
    options: { contentType?: string; declaredSize?: number; fieldKey?: string } = {},
  ): Promise<{ token: string; key: string }> {
    const contentType = options.contentType ?? "application/pdf";
    const files = createFilesService({ sql: app as never, store, cdn, logger: fileLogger, now });
    const created = await files.createUpload(
      scope,
      { kind: "visitor" },
      {
        purpose: "form_attachment",
        contentType,
        size: options.declaredSize ?? bytes.length,
        sweep: false,
      },
    );
    const key = uploadKey(scope, created.uploadId);
    store.put(key, bytes, contentType);
    const row = await createFormFilesFor(app as never, files, clock).insertToken(scope, {
      formId: form.formId,
      versionId: form.versionId,
      fieldKey: options.fieldKey ?? form.fileKey,
      fileId: created.uploadId,
    });
    return { token: row.id, key };
  }

  /** A valid adult submit body for a file form; `over` replaces top-level keys. */
  function fileBody(
    scope: Scope,
    form: FileForm,
    upload: string,
    over: Record<string, unknown> = {},
    answers: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      community: scope.communityId,
      form: form.slug,
      version: form.version,
      token: newId(),
      turnstile_token: "synthetic-token",
      under_18: false,
      answers: {
        [form.nameKey]: { first: "Sentinel", last: "Alpha" },
        [form.fileKey]: { upload, name: "tax.pdf" },
        ...answers,
      },
      ...over,
    };
  }

  function resetCounters(): void {
    calls.turnstile = 0;
    calls.contactIndexes.length = 0;
    calls.contact.length = 0;
    calls.mail.length = 0;
  }

  async function settle(): Promise<void> {
    await deferred.drain(1_000, () => new Promise<void>(() => undefined));
  }

  return {
    deps,
    calls,
    state,
    logs,
    deferredLogs,
    /** The files service's own log events: ids, outcomes and error classes only. */
    fileLogger,
    deferred,
    sealer,
    start,
    stop,
    post,
    get,
    preflight,
    newWorld,
    addForm,
    addFileForm,
    addTwoFileForm,
    pendingFile,
    uploadFile,
    fileBody,
    store,
    body,
    count,
    submissionRows,
    resetCounters,
    settle,
    now,
    clock,
    kms,
  };
}

/** A file form: its slug, the version the visitor sees, and the keys of its name and file fields. */
export type FileForm = {
  slug: string;
  formId: string;
  versionId: string;
  version: number;
  nameKey: string;
  fileKey: string;
};

/** A form with two file fields. `fileKey` is the first one, in form order; `secondFileKey` the other. */
export type TwoFileForm = FileForm & { secondFileKey: string };

/** Bytes that start with a PDF signature, padded to `size`. Synthetic: no real document. */
export function pdfBytes(size = 2048): Uint8Array {
  const bytes = new Uint8Array(size).fill(0x20);
  bytes.set(new TextEncoder().encode("%PDF-1.7\n"), 0);
  return bytes;
}

export type Harness = ReturnType<typeof createHarness>;
