import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";

import { definition, field } from "../../domain/fixtures.js";
import type { FormDefinition } from "../../domain/field-types.js";
import { createFormsRepository, type FormsRepository } from "../../infrastructure/forms.js";
import type {
  FormClock,
  FormSealer,
  FormSealSession,
  SubmissionSeal,
} from "../../infrastructure/ports.js";
import {
  createSubmissionsRepository,
  type InsertSubmissionInput,
  type InsertSubmissionResult,
  type SubmissionsRepository,
} from "../../infrastructure/submissions.js";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../../packages/db/test/.runtime.json",
);

type Runtime = { productOnlyUrl: string; passwords: { app: string } };

export type Direct = ReturnType<typeof createPlaintextDirectSql>;
export type AppSql = ReturnType<typeof createPlaintextAppSql>;
export type Scope = { orgId: string; communityId: string };

export function connect(): { direct: Direct; app: AppSql } {
  const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
  const password = encodeURIComponent(runtime.passwords.app);
  return {
    direct: createPlaintextDirectSql(runtime.productOnlyUrl),
    app: createPlaintextAppSql(`postgres://app:${password}@127.0.0.1:5432/hub_product_only`),
  };
}

/** Names come from the random end of an id, never its start. */
export function tail(): string {
  return newId().replaceAll("-", "").slice(-12);
}

export async function makeScope(direct: Direct): Promise<Scope> {
  const orgId = newId();
  const communityId = newId();
  const t = tail();
  await direct`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${`frm-o-${t}`}, 'au', 'implicit')`;
  await direct`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`frm-c-${t}`}, 'au')`;
  return { orgId, communityId };
}

export async function makeCommunity(direct: Direct, orgId: string): Promise<Scope> {
  const communityId = newId();
  await direct`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`frm-x-${tail()}`}, 'au')`;
  return { orgId, communityId };
}

/** A clock a test moves by hand. Nothing reads the real time. */
export function manualClock(start: Date): FormClock & { set(at: Date): void } {
  let current = start;
  return {
    now: () => current,
    set(at) {
      current = at;
    },
  };
}

/** The same bytes every call: two submissions in two scopes get the same reference. */
export function fixedRandom(bytes: readonly number[]): (length: number) => Uint8Array {
  return (length) => Uint8Array.from({ length }, (_, i) => bytes[i % bytes.length] ?? 0);
}

function aad(label: string, rowId: string): Buffer {
  return Buffer.from(`${label}|${rowId}`, "utf8");
}

function sealWith(key: Buffer, label: string, rowId: string, value: string): Uint8Array {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad(label, rowId));
  const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

function openWith(key: Buffer, label: string, rowId: string, bytes: Uint8Array): string {
  const buf = Buffer.from(bytes);
  const decipher = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
  decipher.setAAD(aad(label, rowId));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
}

export type FakeSealer = FormSealer & {
  /** One per session opened: each stands for one KMS `Decrypt`. */
  readonly opened: { create: number; existing: number };
  reset(): void;
  /** A community has a key from its first `openOrCreate`. */
  hasKey: boolean;
};

/**
 * A sealer over node:crypto with keys made at run time. It never touches the real key code: the
 * forms module may not import crypto, so this stands in for the people module's key session.
 */
export function createFakeSealer(): FakeSealer {
  const enc = randomBytes(32);
  const bidx = randomBytes(32);
  const wrap = randomBytes(32);
  const communityKeyId = newId();

  const session: FormSealSession = {
    async seal(input) {
      return sealWith(enc, input.label, input.rowId, input.value);
    },
    async open(input) {
      return openWith(enc, input.label, input.rowId, input.bytes);
    },
    async blind(input) {
      return new Uint8Array(
        createHmac("sha256", bidx).update(`${input.purpose}\0${input.value}`).digest(),
      );
    },
    async contactIndexes(input) {
      const hash = (purpose: string, value: string) =>
        new Uint8Array(createHmac("sha256", bidx).update(`${purpose}\0${value}`).digest());
      return {
        emailBidx: input.email === null ? null : hash("people.email", input.email),
        phoneBidx: input.phone === null ? null : hash("people.phone", input.phone),
      };
    },
    async sealUnderNewSubmissionKey(input): Promise<SubmissionSeal> {
      const childKey = randomBytes(32);
      const keyId = newId();
      const wrapped = sealWith(
        wrap,
        "forms.submission_key",
        `${input.submissionId}|${keyId}`,
        childKey.toString("hex"),
      );
      return {
        keyId,
        parentKeyId: communityKeyId,
        wrapped,
        ciphertext: sealWith(childKey, input.label, input.submissionId, input.value),
      };
    },
    async openUnderSubmissionKey(input) {
      const hex = openWith(
        wrap,
        "forms.submission_key",
        `${input.submissionId}|${input.keyId}`,
        input.wrapped,
      );
      return openWith(Buffer.from(hex, "hex"), input.label, input.submissionId, input.bytes);
    },
  };

  const sealer: FakeSealer = {
    opened: { create: 0, existing: 0 },
    hasKey: false,
    reset() {
      sealer.opened.create = 0;
      sealer.opened.existing = 0;
    },
    async openOrCreate(_tx: AppTransaction) {
      sealer.opened.create += 1;
      sealer.hasKey = true;
      return session;
    },
    async openExisting(_tx: AppTransaction) {
      sealer.opened.existing += 1;
      return sealer.hasKey ? session : null;
    },
  };
  return sealer;
}

/**
 * True when a sentinel appears in serialised row data, as text or as the hex of its bytes (a bytea
 * column serialises as hex, so plaintext stored in one is only visible that way).
 */
export function leaks(serialised: string, sentinel: string): boolean {
  return (
    serialised.includes(sentinel) || serialised.includes(Buffer.from(sentinel).toString("hex"))
  );
}

export const KEYS = {
  name: field("name", 1).key,
  email: field("email", 2).key,
  phone: field("phone", 3).key,
  note: field("textarea", 4).key,
  secret: field("text", 5).key,
};

/** A definition with a name, a mapped email and phone, a free-text note and a restricted field. */
export function sampleDefinition(): FormDefinition {
  return definition([
    field("name", 1, { required: true }),
    field("email", 2, { mapping: "email" }),
    field("phone", 3, { mapping: "phone" }),
    field("textarea", 4),
    field("text", 5, { classification: "restricted" }),
  ]);
}

export const SETTINGS = { saveContacts: true, confirmationFieldKey: KEYS.email };

export async function publishedForm(
  forms: FormsRepository,
  scope: Scope,
  title: string,
  actor: string,
): Promise<{ formId: string; versionId: string; slug: string }> {
  const created = await forms.createForm(scope, {
    actorUserId: actor,
    title,
    definition: sampleDefinition(),
    settings: SETTINGS,
  });
  const published = await forms.publish(scope, {
    formId: created.id,
    expectedRowVersion: created.rowVersion,
  });
  return { formId: published.id, versionId: published.published?.id ?? "", slug: published.slug };
}

export function adultInput(
  form: { formId: string; versionId: string },
  token: string,
  over: Partial<InsertSubmissionInput> = {},
): InsertSubmissionInput {
  return {
    formId: form.formId,
    versionId: form.versionId,
    token,
    isChild: false,
    confidential: {
      [KEYS.name]: { first: "SentinelAlpha", last: "SentinelBeta" },
      [KEYS.email]: "sentinel.one@example.org",
      [KEYS.phone]: "0491 570 101",
      [KEYS.note]: "SentinelDelta free text line",
    },
    restricted: { [KEYS.secret]: "SentinelEpsilon restricted line" },
    childAnswers: null,
    email: "sentinel.one@example.org",
    phone: "0491 570 101",
    ...over,
  };
}

export function childInput(
  form: { formId: string; versionId: string },
  token: string,
): InsertSubmissionInput {
  return {
    formId: form.formId,
    versionId: form.versionId,
    token,
    isChild: true,
    confidential: {},
    restricted: {},
    childAnswers: {
      [KEYS.name]: { first: "SentinelChildAlpha", last: "SentinelChildBeta" },
      [KEYS.email]: "sentinel.child@example.org",
      [KEYS.note]: "SentinelChildDelta free text line",
    },
  };
}

/** One public submit: its own transaction, one key session, the insert. */
export async function submit(
  app: AppSql,
  sealer: FormSealer,
  subs: SubmissionsRepository,
  scope: Scope,
  input: InsertSubmissionInput,
): Promise<InsertSubmissionResult> {
  return withAppTransaction(app, scope, async (tx) => {
    const session = await sealer.openOrCreate(tx);
    return subs.insertIn(tx, session, input);
  });
}

export function repositories(
  app: AppSql,
  clock: FormClock,
  random?: (length: number) => Uint8Array,
) {
  const forms = createFormsRepository({ sql: app, clock });
  const subs = createSubmissionsRepository({
    sql: app,
    clock,
    ...(random === undefined ? {} : { random }),
  });
  return { forms, subs };
}
