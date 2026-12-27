import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";

import type { RecordsSealer, RecordsSealSession, RequestSeal } from "../../infrastructure/ports.js";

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

function tail(): string {
  return newId().replaceAll("-", "").slice(-12);
}

export async function makeScope(direct: Direct, orgId = newId()): Promise<Scope> {
  const communityId = newId();
  const t = tail();
  await direct`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${`rec-o-${t}`}, 'au', 'implicit') on conflict (id) do nothing`;
  await direct`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`rec-c-${t}`}, 'au')`;
  return { orgId, communityId };
}

/** Runs a transaction the way a route does: scoped, inside a request context so an audit row can be written. */
export function inScope<T>(
  app: AppSql,
  scope: Scope,
  work: (tx: AppTransaction) => Promise<T>,
): Promise<T> {
  return withRequest({ requestId: newId() }, () => withAppTransaction(app, scope, work));
}

const BLOB = Buffer.from("0123456789abcdef0123456789abcdef");

export async function household(direct: Direct, scope: Scope): Promise<string> {
  const id = newId();
  await direct`insert into app.households (id, org_id, community_id) values (${id}, ${scope.orgId}, ${scope.communityId})`;
  return id;
}

export async function adult(
  direct: Direct,
  scope: Scope,
  name: { given: string; family: string },
  householdId: string | null = null,
  options: { hidden?: boolean; email?: Uint8Array | null } = {},
): Promise<string> {
  const id = newId();
  const emailBidx = options.email === undefined || options.email === null ? null : randomBytes(32);
  await direct`
    insert into app.persons (id, org_id, community_id, household_id, version, is_minor, age_basis, given_name, family_name, email, email_bidx)
    values (${id}, ${scope.orgId}, ${scope.communityId}, ${householdId}, 1, false, 'declared_adult', ${name.given}, ${name.family}, ${options.email === undefined || options.email === null ? null : Buffer.from(options.email)}, ${emailBidx})
  `;
  if (options.hidden === true) {
    await direct.begin(async (tx) => {
      await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
      await tx`update app.persons set deleted_at = now() - interval '1 hour', deleted_by = ${newId()} where id = ${id}`;
      await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
    });
  }
  return id;
}

export async function minor(
  direct: Direct,
  scope: Scope,
  householdId: string,
  options: { hidden?: boolean } = {},
): Promise<string> {
  const id = newId();
  await direct`
    insert into app.persons (id, org_id, community_id, household_id, version, is_minor, age_basis, given_name_restricted, family_name_restricted)
    values (${id}, ${scope.orgId}, ${scope.communityId}, ${householdId}, 1, true, 'unknown', ${BLOB}, ${BLOB})
  `;
  if (options.hidden === true) {
    await direct.begin(async (tx) => {
      await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
      await tx`update app.persons set deleted_at = now() - interval '1 hour', deleted_by = ${newId()} where id = ${id}`;
      await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
    });
  }
  return id;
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

export type FakeSealer = RecordsSealer & {
  readonly session: RecordsSealSession;
  /** Counts the calls that open a request's own key. */
  readonly keyOpens: { count: number };
  /** The sealed email a test puts in a persons row, readable by the session as `people.email`. */
  sealEmail(personId: string, email: string): Uint8Array;
  hasKey: boolean;
};

/** A sealer over node:crypto with keys made at run time. The module may not import the key code. */
export function createFakeSealer(): FakeSealer {
  const enc = randomBytes(32);
  const wrap = randomBytes(32);
  const communityKeyId = newId();
  const keyOpens = { count: 0 };

  const session: RecordsSealSession = {
    async seal(input) {
      return sealWith(enc, input.label, input.rowId, input.value);
    },
    async open(input) {
      return openWith(enc, input.label, input.rowId, input.bytes);
    },
    async sealUnderNewSubmissionKey(input): Promise<RequestSeal> {
      const childKey = randomBytes(32);
      const keyId = newId();
      const wrapped = sealWith(
        wrap,
        "records.request_key",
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
      keyOpens.count += 1;
      const hex = openWith(
        wrap,
        "records.request_key",
        `${input.submissionId}|${input.keyId}`,
        input.wrapped,
      );
      return openWith(Buffer.from(hex, "hex"), input.label, input.submissionId, input.bytes);
    },
  };

  const sealer: FakeSealer = {
    session,
    keyOpens,
    hasKey: false,
    sealEmail: (personId, email) => sealWith(enc, "people.email", personId, email),
    async openOrCreate(_tx: AppTransaction) {
      sealer.hasKey = true;
      return session;
    },
    async openExisting(_tx: AppTransaction) {
      return sealer.hasKey ? session : null;
    },
  };
  return sealer;
}

export function leaks(serialised: string, sentinel: string): boolean {
  return (
    serialised.includes(sentinel) || serialised.includes(Buffer.from(sentinel).toString("hex"))
  );
}

/** The audit rows of one action in a community: the targets, purpose and actor, never a value. */
export async function auditRows(
  direct: Direct,
  scope: Scope,
  action: string,
): Promise<{ actor_id: string | null; purpose: string; target_ids: string[] }[]> {
  return direct<{ actor_id: string | null; purpose: string; target_ids: string[] }[]>`
    select actor_id::text as actor_id, purpose, target_ids::text[] as target_ids
    from app.audit_events
    where org_id = ${scope.orgId} and action = ${action}
    order by seq
  `;
}

/** Every audit row of the community as text, for the canary test. */
export async function allAuditText(direct: Direct, scope: Scope): Promise<string> {
  const rows = await direct<{ row: unknown }[]>`
    select to_jsonb(e) as row from app.audit_events e where org_id = ${scope.orgId}
  `;
  return JSON.stringify(rows);
}

export async function pdfFile(direct: Direct, scope: Scope, status = "ready"): Promise<string> {
  const id = newId();
  await direct`
    insert into app.files (org_id, community_id, id, purpose, content_type, size_bytes, status, etag, object_key, created_by, created_at, updated_at)
    values (${scope.orgId}, ${scope.communityId}, ${id}, 'certificate_pdf', 'application/pdf', 10, ${status}, 'etag', ${`k/${id}`}, ${newId()}, now(), now())
  `;
  return id;
}

export async function fileStatus(direct: Direct, id: string): Promise<string | undefined> {
  const rows = await direct<{ status: string }[]>`select status from app.files where id = ${id}`;
  return rows[0]?.status;
}

export type FakeFiles = {
  discard(tx: AppTransaction, scope: Scope, fileId: string): Promise<void>;
  claimForAttach(tx: AppTransaction, scope: Scope, fileId: string, purpose: string): Promise<void>;
  prepareAttach(scope: Scope, fileId: string, purpose: string): Promise<{ fileId: string }>;
  openUrl(scope: Scope, fileId: string, disposition: "inline" | "attachment"): Promise<string>;
  readonly calls: { op: string; fileId: string }[];
};

/** Does what the files service does to the row, with no object store: one SQL update each. */
export function createFakeFiles(): FakeFiles {
  const calls: { op: string; fileId: string }[] = [];
  return {
    calls,
    async discard(tx, _scope, fileId) {
      calls.push({ op: "discard", fileId });
      const rows = await tx<{ id: string }[]>`
        update app.files set status = 'discarded' where id = ${fileId}::uuid returning id
      `;
      if (rows.length === 0) {
        throw new Error("not_found");
      }
    },
    async claimForAttach(tx, _scope, fileId, purpose) {
      calls.push({ op: "claim", fileId });
      const rows = await tx<{ purpose: string }[]>`
        update app.files set status = 'ready'
        where id = ${fileId}::uuid and status in ('checked', 'ready') returning purpose
      `;
      if (rows[0]?.purpose !== purpose) {
        throw new Error("invalid_input");
      }
    },
    async prepareAttach(_scope, fileId) {
      calls.push({ op: "prepare", fileId });
      return { fileId };
    },
    async openUrl(_scope, fileId, disposition) {
      calls.push({ op: `open-${disposition}`, fileId });
      return `https://files.test/${fileId}`;
    },
  };
}

export async function documentFile(
  direct: Direct,
  scope: Scope,
  options: { status?: string; purpose?: string; contentType?: string } = {},
): Promise<string> {
  const id = newId();
  await direct`
    insert into app.files (org_id, community_id, id, purpose, content_type, size_bytes, status, etag, object_key, created_by, created_at, updated_at)
    values (${scope.orgId}, ${scope.communityId}, ${id}, ${options.purpose ?? "record_document"}, ${options.contentType ?? "application/pdf"}, 10, ${options.status ?? "ready"}, 'etag', ${`k/${id}`}, ${newId()}, now(), now())
  `;
  return id;
}
