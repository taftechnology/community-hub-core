import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";

import type { MembershipSealer, MembershipSealSession } from "../../infrastructure/ports.js";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../../packages/db/test/.runtime.json",
);

type Runtime = { productOnlyUrl: string; passwords: { app: string } };

export type Direct = ReturnType<typeof createPlaintextDirectSql>;
export type AppSql = ReturnType<typeof createPlaintextAppSql>;
export type Scope = { orgId: string; communityId: string };

/** `owner` is the database owner's own login, with the same settings as the app's. */
export function connect(): { direct: Direct; app: AppSql; owner: AppSql } {
  const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
  const password = encodeURIComponent(runtime.passwords.app);
  return {
    direct: createPlaintextDirectSql(runtime.productOnlyUrl),
    app: createPlaintextAppSql(`postgres://app:${password}@127.0.0.1:5432/hub_product_only`),
    owner: createPlaintextAppSql(runtime.productOnlyUrl),
  };
}

function tail(): string {
  return newId().replaceAll("-", "").slice(-12);
}

export async function makeScope(direct: Direct, orgId = newId()): Promise<Scope> {
  const communityId = newId();
  const t = tail();
  await direct`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${`mem-o-${t}`}, 'au', 'implicit') on conflict (id) do nothing`;
  await direct`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`mem-c-${t}`}, 'au')`;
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

/**
 * The same transaction on the owner's connection, which row-level security does not stop: only the
 * query's own organisation and community keep another community's rows out.
 */
export function inScopeWithoutRls<T>(
  owner: AppSql,
  scope: Scope,
  work: (tx: AppTransaction) => Promise<T>,
): Promise<T> {
  return withRequest({ requestId: newId() }, () =>
    owner.begin(async (tx) => {
      await tx`select set_config('app.org_id', ${scope.orgId}, true), set_config('app.community_id', ${scope.communityId}, true)`;
      return work(tx as unknown as AppTransaction);
    }),
  ) as Promise<T>;
}

/** An adult contact, with an email and phone sealed and indexed as the sealer below does it. */
export async function adult(
  direct: Direct,
  scope: Scope,
  sealer: FakeSealer,
  options: { given?: string; family?: string; email?: string; phone?: string } = {},
): Promise<string> {
  const id = newId();
  const sealed = async (label: string, value: string | undefined) =>
    value === undefined
      ? null
      : Buffer.from(await sealer.session.seal({ label, rowId: id, value }));
  const email = await sealed("people.email", options.email);
  const phone = await sealed("people.phone", options.phone);
  const { emailBidx } = await sealer.session.contactIndexes({
    email: options.email ?? null,
    phone: null,
  });
  await direct`
    insert into app.persons (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name, email, email_bidx, phone, phone_bidx)
    values (${id}, ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult', ${options.given ?? "Alex"}, ${options.family ?? "Sample"}, ${email}, ${emailBidx === null ? null : Buffer.from(emailBidx)}, ${phone}, ${phone === null ? null : randomBytes(32)})
  `;
  return id;
}

const BLOB = Buffer.from("0123456789abcdef0123456789abcdef");

export async function minor(direct: Direct, scope: Scope): Promise<string> {
  const id = newId();
  const householdId = newId();
  await direct`insert into app.households (id, org_id, community_id) values (${householdId}, ${scope.orgId}, ${scope.communityId})`;
  await direct`
    insert into app.persons (id, org_id, community_id, household_id, version, is_minor, age_basis, given_name_restricted, family_name_restricted)
    values (${id}, ${scope.orgId}, ${scope.communityId}, ${householdId}, 1, true, 'unknown', ${BLOB}, ${BLOB})
  `;
  return id;
}

/** Hides a contact as a staff delete does, or brings it back. */
export async function setHidden(direct: Direct, id: string, hidden: boolean): Promise<void> {
  await direct.begin(async (tx) => {
    await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
    await tx`
      update app.persons
      set deleted_at = case when ${hidden} then now() - interval '800 hours' end,
        deleted_by = case when ${hidden} then ${newId()}::uuid end
      where id = ${id}
    `;
    await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
  });
}

function sealWith(key: Buffer, label: string, rowId: string, value: string): Uint8Array {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`${label}|${rowId}`, "utf8"));
  const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

function openWith(key: Buffer, label: string, rowId: string, bytes: Uint8Array): string {
  const buf = Buffer.from(bytes);
  const decipher = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
  decipher.setAAD(Buffer.from(`${label}|${rowId}`, "utf8"));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
}

export type FakeSealer = MembershipSealer & {
  readonly session: MembershipSealSession;
  hasKey: boolean;
};

/** A sealer over node:crypto with keys made at run time. The module may not import the key code. */
export function createFakeSealer(): FakeSealer {
  const enc = randomBytes(32);
  const bidx = randomBytes(32);
  const session: MembershipSealSession = {
    async seal(input) {
      return sealWith(enc, input.label, input.rowId, input.value);
    },
    async open(input) {
      return openWith(enc, input.label, input.rowId, input.bytes);
    },
    async contactIndexes(input) {
      const emailBidx =
        input.email === null
          ? null
          : createHmac("sha256", bidx).update(input.email.trim().toLowerCase()).digest();
      return { emailBidx, phoneBidx: null };
    },
  };
  const sealer: FakeSealer = {
    session,
    hasKey: false,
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

/** Every audit row of the community: the action, actor and targets, never a value. */
export async function auditRows(
  direct: Direct,
  scope: Scope,
): Promise<
  { action: string; actor_kind: string; actor_id: string | null; target_ids: string[] }[]
> {
  return direct<
    { action: string; actor_kind: string; actor_id: string | null; target_ids: string[] }[]
  >`
    select action, actor_kind, actor_id::text as actor_id, target_ids::text[] as target_ids
    from app.audit_events
    where org_id = ${scope.orgId}
    order by seq
  `;
}

export async function allAuditText(direct: Direct, scope: Scope): Promise<string> {
  const rows = await direct<{ row: unknown }[]>`
    select to_jsonb(e) as row from app.audit_events e where org_id = ${scope.orgId}
  `;
  return JSON.stringify(rows);
}
