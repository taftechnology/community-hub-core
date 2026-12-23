import { createHash, generateKeyPairSync, sign as signDer } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextIdentitySql } from "@community-hub/db/plaintext";
import { beforeAll, describe, expect, it } from "vitest";

import { encodeCbor, type Cbor } from "../domain/cbor.js";
import { MemberAccountMailUnavailable } from "../domain/member-account-mail.js";
import { androidApkKeyHashOrigin } from "../domain/member-passkey-origin.js";
import { closeAccount } from "./close-account.js";
import { insertIdentityUser } from "./identity-user.js";
import {
  beginMemberPasskeyConfirm,
  beginMemberPasskeySetUp,
  finishMemberPasskeyConfirm,
  finishMemberPasskeySetUp,
  hasMemberPasskey,
  isMemberStepOpen,
  memberStepState,
  resetMemberPasskeys,
  type MemberPasskeyConfig,
  type MemberPasskeyDeps,
} from "./member-passkey.js";
import { createMemberSession } from "./member-sign-in.js";
import { finishOperatorAuthentication } from "./operator.js";
import { verifyPasskeyAssertion } from "./passkey.js";
import { lockSecondFactor } from "./second-factor-lock.js";
import { readSessionFreshness } from "./second-factor-reset.js";
import {
  beginFreshPasskey,
  beginSecondStepPasskey,
  consumeFreshFactor,
  signInWithPasskey,
  verifyFreshPasskey,
  verifySecondStepPasskey,
} from "./second-factor.js";
import { createSession, createSessionWithoutRecord } from "./session.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ef".repeat(16)}`;
const APEX = "example.test";
const FINGERPRINTS = [
  Array.from({ length: 32 }, () => "AB").join(":"),
  Array.from({ length: 32 }, () => "7F").join(":"),
];
const ANDROID_ORIGINS = FINGERPRINTS.map(androidApkKeyHashOrigin);
const CONFIG: MemberPasskeyConfig = {
  rpId: APEX,
  origins: [`https://${APEX}`, ...ANDROID_ORIGINS],
};
const SIGNED_IN = new Date("2026-12-22T01:00:00.000Z");
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const after = (ms: number, from: Date = SIGNED_IN): Date => new Date(from.getTime() + ms);

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);
const runtime = (): { productOnlyUrl: string; passwords: { identity: string } } =>
  JSON.parse(readFileSync(RUNTIME, "utf8")) as ReturnType<typeof runtime>;

type IdentitySql = ReturnType<typeof createPlaintextIdentitySql>;

const kms = await createLocalKmsPort();

beforeAll(async () => {
  const migration = createPlaintextDirectSql(runtime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

async function clear(sql: IdentitySql): Promise<void> {
  const direct = createPlaintextDirectSql(runtime().productOnlyUrl);
  try {
    await direct`delete from identity.second_factor_events`;
    await direct`delete from identity.session_events`;
  } finally {
    await direct.end({ timeout: 1 });
  }
  await sql`delete from identity.setup_codes`;
  await sql`delete from identity.backup_codes`;
  await sql`delete from identity.totp_credentials`;
  await sql`delete from identity.sessions`;
  await sql`delete from identity.passkey_credentials`;
  await sql`delete from identity.passkey_challenges`;
  await sql`delete from identity.users`;
  await sql`delete from identity.identity_keys`;
}

async function withSql(run: (sql: IdentitySql) => Promise<void>): Promise<void> {
  const password = encodeURIComponent(runtime().passwords.identity);
  const sql = createPlaintextIdentitySql(
    `postgres://identity:${password}@127.0.0.1:5432/hub_product_only`,
  );
  try {
    await clear(sql);
    await run(sql);
  } finally {
    await clear(sql);
    await sql.end({ timeout: 1 });
  }
}

/**
 * Holds the account's second-factor lock, starts the calls, and lets go once all of them are
 * waiting for it. Fails when a call finishes without waiting.
 */
async function whileLocked<T>(
  sql: IdentitySql,
  userId: string,
  waiters: number,
  start: () => Promise<T>[],
): Promise<T[]> {
  const observer = createPlaintextDirectSql(runtime().productOnlyUrl);
  let settled = 0;
  let running: Promise<T>[] = [];
  try {
    await sql.begin(async (tx) => {
      await lockSecondFactor(tx, userId);
      running = start().map((call) => call.finally(() => (settled += 1)));
      let waiting = 0;
      for (let poll = 0; poll < 300 && waiting < waiters && settled === 0; poll += 1) {
        await new Promise((resolve) => setTimeout(resolve, 15));
        const rows = await observer<{ n: number }[]>`
          with lock_key as (select hashtextextended('2fa:' || ${userId}::text, 0) as key)
          select count(*)::int as n from pg_locks l, lock_key
          where l.locktype = 'advisory' and l.objsubid = 1 and not l.granted
            and l.classid::bigint = ((lock_key.key >> 32) & 4294967295::bigint)
            and l.objid::bigint = (lock_key.key & 4294967295::bigint)
        `;
        waiting = rows[0]?.n ?? 0;
      }
      expect({ waiting, settled }).toEqual({ waiting: waiters, settled: 0 });
    });
    return await Promise.all(running);
  } finally {
    await Promise.allSettled(running);
    await observer.end({ timeout: 1 });
  }
}

// A software authenticator.

function concat(parts: Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(parts));
}

const sha256 = (value: Uint8Array | string): Uint8Array =>
  new Uint8Array(createHash("sha256").update(value).digest());

type Authenticator = {
  credentialId: Uint8Array;
  cose: Uint8Array;
  signCount: number;
  sign: (data: Uint8Array) => Uint8Array;
};

function authenticator(): Authenticator {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const cose = encodeCbor(
    new Map<Cbor, Cbor>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, new Uint8Array(Buffer.from(jwk.x ?? "", "base64url"))],
      [-3, new Uint8Array(Buffer.from(jwk.y ?? "", "base64url"))],
    ]),
  );
  return {
    credentialId: crypto.getRandomValues(new Uint8Array(32)),
    cose,
    signCount: 0,
    sign: (data) =>
      new Uint8Array(signDer("sha256", data, { key: privateKey, dsaEncoding: "der" })),
  };
}

type Ceremony = { rpId?: string; origin?: string; userVerified?: boolean };

function clientData(type: string, challenge: Uint8Array, origin: string): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({ type, challenge: Buffer.from(challenge).toString("base64url"), origin }),
  );
}

function authData(rpId: string, flags: number, signCount: number, attested?: Uint8Array) {
  const count = new Uint8Array(4);
  new DataView(count.buffer).setUint32(0, signCount);
  return concat([sha256(rpId), Uint8Array.of(flags), count, ...(attested ? [attested] : [])]);
}

function registration(key: Authenticator, challenge: Uint8Array, ceremony: Ceremony = {}) {
  const length = new Uint8Array(2);
  new DataView(length.buffer).setUint16(0, key.credentialId.byteLength);
  const flags = 0x01 | 0x40 | (ceremony.userVerified === false ? 0 : 0x04);
  const data = authData(
    ceremony.rpId ?? APEX,
    flags,
    0,
    concat([new Uint8Array(16), length, key.credentialId, key.cose]),
  );
  return {
    clientDataJSON: clientData("webauthn.create", challenge, ceremony.origin ?? `https://${APEX}`),
    attestationObject: encodeCbor(
      new Map<Cbor, Cbor>([
        ["fmt", "none"],
        ["attStmt", new Map<Cbor, Cbor>()],
        ["authData", data],
      ]),
    ),
  };
}

function assertion(key: Authenticator, challenge: Uint8Array, ceremony: Ceremony = {}) {
  key.signCount += 1;
  const flags = 0x01 | (ceremony.userVerified === false ? 0 : 0x04);
  const authenticatorData = authData(ceremony.rpId ?? APEX, flags, key.signCount);
  const clientDataJSON = clientData(
    "webauthn.get",
    challenge,
    ceremony.origin ?? `https://${APEX}`,
  );
  return {
    credentialId: key.credentialId,
    clientDataJSON,
    authenticatorData,
    signature: key.sign(concat([authenticatorData, sha256(clientDataJSON)])),
  };
}

// Fixtures.

class Mail {
  sent: { kind: "added" | "reset"; to: string }[] = [];
  logged: unknown[] = [];
  fail = false;
  deps: MemberPasskeyDeps = {
    mail: {
      sendDeleted: () => Promise.resolve(),
      sendPasskeyAdded: ({ to }) => this.record("added", to),
      sendPasskeyReset: ({ to }) => this.record("reset", to),
    },
    log: (fields) => this.logged.push(fields),
  };

  private record(kind: "added" | "reset", to: string): Promise<void> {
    if (this.fail) {
      return Promise.reject(new MemberAccountMailUnavailable());
    }
    this.sent.push({ kind, to });
    return Promise.resolve();
  }
}

type Member = {
  userId: string;
  email: string;
  orgId: string;
  communityId: string;
  accessToken: string;
};

async function signInAs(
  sql: IdentitySql,
  userId: string,
  email: string,
  input: { orgId?: string; communityId?: string; now?: Date } = {},
): Promise<Member> {
  const orgId = input.orgId ?? newId();
  const communityId = input.communityId ?? newId();
  const session = await createMemberSession(sql, kms, KEY_ARN, {
    userId,
    orgId,
    communityId,
    now: input.now ?? SIGNED_IN,
  });
  return { userId, email, orgId, communityId, accessToken: session.accessToken };
}

async function newMember(sql: IdentitySql, email = "parent@example.test"): Promise<Member> {
  const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, { email });
  return signInAs(sql, userId, email);
}

const call = (member: Member, now: Date) => ({
  accessToken: member.accessToken,
  communityId: member.communityId,
  now,
});

async function setUp(
  sql: IdentitySql,
  member: Member,
  now: Date,
  options: { key?: Authenticator; mail?: Mail; ceremony?: Ceremony } = {},
) {
  const key = options.key ?? authenticator();
  const mail = options.mail ?? new Mail();
  const begun = await beginMemberPasskeySetUp(sql, kms, KEY_ARN, {
    ...call(member, now),
    config: CONFIG,
  });
  if (begun.outcome !== "started") {
    return { outcome: begun.outcome, key };
  }
  const finished = await finishMemberPasskeySetUp(
    sql,
    kms,
    KEY_ARN,
    {
      ...call(member, now),
      config: CONFIG,
      ...registration(key, begun.options.challenge, options.ceremony),
    },
    mail.deps,
  );
  return { ...finished, key };
}

async function beginConfirm(sql: IdentitySql, member: Member, now: Date) {
  const begun = await beginMemberPasskeyConfirm(sql, kms, KEY_ARN, {
    ...call(member, now),
    config: CONFIG,
  });
  if (begun.outcome !== "started") {
    throw new Error(`confirm did not start: ${begun.outcome}`);
  }
  return begun.options;
}

function finishConfirm(
  sql: IdentitySql,
  member: Member,
  now: Date,
  answer: ReturnType<typeof assertion>,
) {
  return finishMemberPasskeyConfirm(sql, kms, KEY_ARN, {
    ...call(member, now),
    config: CONFIG,
    ...answer,
  });
}

async function confirm(
  sql: IdentitySql,
  member: Member,
  key: Authenticator,
  now: Date,
  ceremony?: Ceremony,
) {
  const options = await beginConfirm(sql, member, now);
  return finishConfirm(sql, member, now, assertion(key, options.challenge, ceremony));
}

const open = (sql: IdentitySql, member: Member, now: Date) =>
  isMemberStepOpen(sql, kms, KEY_ARN, call(member, now));

const count = async (sql: IdentitySql, userId: string, forMember = true): Promise<number> => {
  const rows = await sql<{ n: number }[]>`
    select count(*)::int as n from identity.passkey_credentials
    where user_id = ${userId} and for_member = ${forMember}
  `;
  return rows[0]?.n ?? 0;
};

async function insertPasskey(
  sql: IdentitySql,
  userId: string,
  key: Authenticator,
  input: { rpId: string | null; forMember: boolean; userVerified?: boolean },
): Promise<void> {
  await sql`
    insert into identity.passkey_credentials
      (id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at, for_member)
    values (
      ${newId()}, ${userId}, ${key.credentialId}, ${key.cose}, 0, ${input.rpId},
      ${input.userVerified ?? true}, ${SIGNED_IN}, ${input.forMember}
    )
  `;
}

describe("setting up an app passkey", () => {
  it("stores a member passkey within 10 minutes of signing in and opens the step", async () => {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      const mail = new Mail();
      const now = after(10 * MINUTE);
      await expect(memberStepState(sql, kms, KEY_ARN, call(member, now))).resolves.toEqual({
        outcome: "ok",
        setUp: false,
        openUntil: null,
        canSetUp: true,
      });

      await expect(setUp(sql, member, now, { mail })).resolves.toMatchObject({
        outcome: "set_up",
        openUntil: after(5 * MINUTE, now),
      });

      const rows = await sql`
        select rp_id, user_verified, for_member from identity.passkey_credentials
        where user_id = ${member.userId}
      `;
      expect(rows).toEqual([{ rp_id: APEX, user_verified: true, for_member: true }]);
      const events = await sql`
        select event, actor_user_id from identity.second_factor_events
        where user_id = ${member.userId}
      `;
      expect(events).toEqual([{ event: "member_passkey_added", actor_user_id: null }]);
      await expect(open(sql, member, now)).resolves.toBe(true);
      await expect(memberStepState(sql, kms, KEY_ARN, call(member, now))).resolves.toEqual({
        outcome: "ok",
        setUp: true,
        openUntil: after(5 * MINUTE, now),
        canSetUp: true,
      });
      expect(mail.sent).toEqual([{ kind: "added", to: member.email }]);
    });
  });

  it("names the account's address on the phone and asks for user verification", async () => {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      const begun = await beginMemberPasskeySetUp(sql, kms, KEY_ARN, {
        ...call(member, SIGNED_IN),
        config: CONFIG,
      });
      expect(begun).toMatchObject({
        outcome: "started",
        options: {
          rp: { id: APEX },
          user: { name: member.email, displayName: member.email },
          authenticatorSelection: { userVerification: "required" },
        },
      });
      const stored = await sql`select user_verification from identity.passkey_challenges`;
      expect(stored).toEqual([{ user_verification: "required" }]);
    });
  });

  it("asks to sign in again at 10 minutes and 1 second", async () => {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      const late = after(10 * MINUTE + SECOND);
      await expect(setUp(sql, member, late)).resolves.toMatchObject({ outcome: "sign_in_again" });
      await expect(memberStepState(sql, kms, KEY_ARN, call(member, late))).resolves.toMatchObject({
        canSetUp: false,
      });

      // Begun in time, finished late.
      const begun = await beginMemberPasskeySetUp(sql, kms, KEY_ARN, {
        ...call(member, after(9 * MINUTE)),
        config: CONFIG,
      });
      if (begun.outcome !== "started") {
        throw new Error("set-up did not start");
      }
      await expect(
        finishMemberPasskeySetUp(
          sql,
          kms,
          KEY_ARN,
          {
            ...call(member, late),
            config: CONFIG,
            ...registration(authenticator(), begun.options.challenge),
          },
          new Mail().deps,
        ),
      ).resolves.toEqual({ outcome: "sign_in_again" });
      await expect(count(sql, member.userId)).resolves.toBe(0);
    });
  });

  it("adds another only while the step is open, excluding the ones held, up to five", async () => {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      const first = await setUp(sql, member, SIGNED_IN);
      const closed = after(5 * MINUTE + SECOND);
      await expect(setUp(sql, member, closed)).resolves.toMatchObject({
        outcome: "second_step_required",
      });

      const begun = await beginMemberPasskeySetUp(sql, kms, KEY_ARN, {
        ...call(member, SIGNED_IN),
        config: CONFIG,
      });
      expect(begun).toMatchObject({
        options: {
          excludeCredentials: [{ type: "public-key", id: first.key.credentialId }],
        },
      });

      for (let index = 2; index <= 5; index += 1) {
        await expect(setUp(sql, member, after(MINUTE))).resolves.toMatchObject({
          outcome: "set_up",
        });
      }
      await expect(setUp(sql, member, after(2 * MINUTE))).resolves.toMatchObject({
        outcome: "too_many_passkeys",
      });
      await expect(
        memberStepState(sql, kms, KEY_ARN, call(member, after(2 * MINUTE))),
      ).resolves.toMatchObject({ setUp: true, canSetUp: false });
      await expect(count(sql, member.userId)).resolves.toBe(5);
    });
  });

  it("stores one of two first set-ups made at once", async () => {
    await withSql(async (sql) => {
      // Two sign-ins of one account: two phones.
      const one = await newMember(sql);
      const two = await signInAs(sql, one.userId, one.email);
      const begin = async (member: Member) => {
        const begun = await beginMemberPasskeySetUp(sql, kms, KEY_ARN, {
          ...call(member, SIGNED_IN),
          config: CONFIG,
        });
        if (begun.outcome !== "started") {
          throw new Error("set-up did not start");
        }
        return {
          ...call(member, SIGNED_IN),
          config: CONFIG,
          ...registration(authenticator(), begun.options.challenge),
        };
      };
      const inputs = [await begin(one), await begin(two)];
      // The account's lock is held, so both calls have passed their first reading of the rules
      // and neither may write until it takes the lock and reads them again.
      const results = await whileLocked(sql, one.userId, inputs.length, () =>
        inputs.map((input) => finishMemberPasskeySetUp(sql, kms, KEY_ARN, input, new Mail().deps)),
      );
      expect(results.map((result) => result.outcome).sort()).toEqual([
        "second_step_required",
        "set_up",
      ]);
      await expect(count(sql, one.userId)).resolves.toBe(1);
    });
  });
});

describe("confirming with an app passkey", () => {
  it("opens this session for 5 minutes and no other session of the account", async () => {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      const other = await signInAs(sql, member.userId, member.email);
      const { key } = await setUp(sql, member, SIGNED_IN);
      const now = after(60 * MINUTE);
      await expect(open(sql, member, now)).resolves.toBe(false);

      const options = await beginConfirm(sql, member, now);
      expect(options).toMatchObject({
        rpId: APEX,
        userVerification: "required",
        allowCredentials: [{ type: "public-key", id: key.credentialId }],
      });
      await expect(
        finishConfirm(sql, member, now, assertion(key, options.challenge)),
      ).resolves.toEqual({ outcome: "confirmed", openUntil: after(5 * MINUTE, now) });

      await expect(open(sql, member, now)).resolves.toBe(true);
      await expect(open(sql, other, now)).resolves.toBe(false);
    });
  });

  it("is closed at 5 minutes and 1 second", async () => {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      const { key } = await setUp(sql, member, SIGNED_IN);
      const now = after(60 * MINUTE);
      await confirm(sql, member, key, now);
      await expect(open(sql, member, after(5 * MINUTE, now))).resolves.toBe(true);
      await expect(open(sql, member, after(5 * MINUTE + SECOND, now))).resolves.toBe(false);
      await expect(
        memberStepState(sql, kms, KEY_ARN, call(member, after(5 * MINUTE + SECOND, now))),
      ).resolves.toMatchObject({ openUntil: null });
    });
  });

  it("says not_set_up to an account with no app passkey, a staff passkey or not", async () => {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      const staffKey = authenticator();
      await insertPasskey(sql, member.userId, staffKey, { rpId: APEX, forMember: false });
      await expect(
        beginMemberPasskeyConfirm(sql, kms, KEY_ARN, {
          ...call(member, SIGNED_IN),
          config: CONFIG,
        }),
      ).resolves.toEqual({ outcome: "not_set_up" });
      await expect(
        finishConfirm(sql, member, SIGNED_IN, assertion(staffKey, new Uint8Array(32))),
      ).resolves.toEqual({ outcome: "not_set_up" });
    });
  });

  it.each(["https://example.test", ...ANDROID_ORIGINS])(
    "accepts the app's origin %s",
    async (origin) => {
      await withSql(async (sql) => {
        const member = await newMember(sql);
        const made = await setUp(sql, member, SIGNED_IN, { ceremony: { origin } });
        expect(made.outcome).toBe("set_up");
        await expect(confirm(sql, member, made.key, SIGNED_IN, { origin })).resolves.toMatchObject({
          outcome: "confirmed",
        });
      });
    },
  );
});

describe("refusals, all not_confirmed", () => {
  const NOT_CONFIRMED = { outcome: "not_confirmed" };

  async function refusedBothWays(ceremony: Ceremony): Promise<void> {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      await expect(setUp(sql, member, SIGNED_IN, { ceremony })).resolves.toMatchObject(
        NOT_CONFIRMED,
      );
      await expect(count(sql, member.userId)).resolves.toBe(0);
      const { key } = await setUp(sql, member, SIGNED_IN);
      const now = after(60 * MINUTE);
      await expect(confirm(sql, member, key, now, ceremony)).resolves.toEqual(NOT_CONFIRMED);
      await expect(open(sql, member, now)).resolves.toBe(false);
    });
  }

  it("no user verification is refused", async () => {
    await refusedBothWays({ userVerified: false });
  });

  it("no user verification is refused even against a challenge that only preferred it", async () => {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      const prefer = () =>
        sql`update identity.passkey_challenges set user_verification = 'preferred'`;
      const begun = await beginMemberPasskeySetUp(sql, kms, KEY_ARN, {
        ...call(member, SIGNED_IN),
        config: CONFIG,
      });
      if (begun.outcome !== "started") {
        throw new Error("set-up did not start");
      }
      await prefer();
      await expect(
        finishMemberPasskeySetUp(
          sql,
          kms,
          KEY_ARN,
          {
            ...call(member, SIGNED_IN),
            config: CONFIG,
            ...registration(authenticator(), begun.options.challenge, { userVerified: false }),
          },
          new Mail().deps,
        ),
      ).resolves.toEqual(NOT_CONFIRMED);

      const { key } = await setUp(sql, member, SIGNED_IN);
      const options = await beginConfirm(sql, member, SIGNED_IN);
      await prefer();
      await expect(
        finishConfirm(
          sql,
          member,
          SIGNED_IN,
          assertion(key, options.challenge, { userVerified: false }),
        ),
      ).resolves.toEqual(NOT_CONFIRMED);
    });
  });

  it("stores required on the confirm challenge", async () => {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      await setUp(sql, member, SIGNED_IN);
      await beginConfirm(sql, member, SIGNED_IN);
      const stored = await sql`
        select user_verification from identity.passkey_challenges where kind = 'authenticate'
      `;
      expect(stored).toEqual([{ user_verification: "required" }]);
    });
  });

  it.each([
    ["a parish's subdomain", "https://st-mary.example.test"],
    ["the admin host", "https://admin.example.test"],
    ["an unlisted Android hash", androidApkKeyHashOrigin(Array(32).fill("01").join(":"))],
  ])("wrong origin: %s", async (_name, origin) => {
    await refusedBothWays({ origin });
  });

  it("a wrong domain", async () => {
    await refusedBothWays({ rpId: "admin.example.test" });
  });

  it("a used, expired or another account's challenge", async () => {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      const { key } = await setUp(sql, member, SIGNED_IN);
      const stranger = await newMember(sql, "stranger@example.test");
      const theirs = await setUp(sql, stranger, SIGNED_IN);

      const used = await beginConfirm(sql, member, SIGNED_IN);
      await finishConfirm(sql, member, SIGNED_IN, assertion(key, used.challenge));
      await expect(
        finishConfirm(sql, member, SIGNED_IN, assertion(key, used.challenge)),
      ).resolves.toEqual(NOT_CONFIRMED);

      const stale = await beginConfirm(sql, member, SIGNED_IN);
      await expect(
        finishConfirm(sql, member, after(5 * MINUTE + SECOND), assertion(key, stale.challenge)),
      ).resolves.toEqual(NOT_CONFIRMED);

      const foreign = await beginConfirm(sql, stranger, SIGNED_IN);
      await expect(
        finishConfirm(sql, member, SIGNED_IN, assertion(key, foreign.challenge)),
      ).resolves.toEqual(NOT_CONFIRMED);
      expect(theirs.outcome).toBe("set_up");
    });
  });

  it("another account's passkey", async () => {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      await setUp(sql, member, SIGNED_IN);
      const stranger = await newMember(sql, "stranger@example.test");
      const theirs = await setUp(sql, stranger, SIGNED_IN);
      const now = after(60 * MINUTE);
      await expect(confirm(sql, member, theirs.key, now)).resolves.toEqual(NOT_CONFIRMED);
      await expect(open(sql, member, now)).resolves.toBe(false);
    });
  });

  it("a staff passkey of the same account", async () => {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      await setUp(sql, member, SIGNED_IN);
      const staffKey = authenticator();
      await insertPasskey(sql, member.userId, staffKey, { rpId: APEX, forMember: false });
      const now = after(60 * MINUTE);
      const options = await beginConfirm(sql, member, now);
      expect(options.allowCredentials).toHaveLength(1);
      await expect(
        finishConfirm(sql, member, now, assertion(staffKey, options.challenge)),
      ).resolves.toEqual(NOT_CONFIRMED);
    });
  });

  it("a null rp_id, on a passkey or on a challenge", async () => {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      const { key } = await setUp(sql, member, SIGNED_IN);
      const legacy = authenticator();
      await insertPasskey(sql, member.userId, legacy, { rpId: null, forMember: false });
      const now = after(60 * MINUTE);
      await expect(confirm(sql, member, legacy, now)).resolves.toEqual(NOT_CONFIRMED);

      const options = await beginConfirm(sql, member, now);
      await sql`update identity.passkey_challenges set rp_id = null`;
      await expect(
        finishConfirm(sql, member, now, assertion(key, options.challenge)),
      ).resolves.toEqual(NOT_CONFIRMED);
    });
  });

  it("refuses another community, another kind of session and an ended session", async () => {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      const tenant = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId: member.userId,
        now: SIGNED_IN,
        factor: "passkey_uv",
      });
      for (const wrong of [
        { ...member, communityId: newId() },
        { ...member, accessToken: tenant.accessToken },
      ]) {
        await expect(memberStepState(sql, kms, KEY_ARN, call(wrong, SIGNED_IN))).resolves.toEqual({
          outcome: "refused",
        });
        await expect(setUp(sql, wrong, SIGNED_IN)).resolves.toMatchObject({ outcome: "refused" });
        await expect(open(sql, wrong, SIGNED_IN)).resolves.toBe(false);
      }
      await sql`update identity.sessions set revoked_at = ${SIGNED_IN}`;
      await expect(setUp(sql, member, SIGNED_IN)).resolves.toMatchObject({ outcome: "refused" });
    });
  });
});

describe("an app passkey is no staff or operator passkey", () => {
  // The staff and operator paths are called with the app's own domain, the worst case, so that only
  // `for_member` keeps the passkey out.
  it("is refused by every staff and operator check", async () => {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      const { key } = await setUp(sql, member, SIGNED_IN);
      const factorless = await createSession(sql, kms, KEY_ARN, {
        userId: member.userId,
        now: SIGNED_IN,
        kind: "second_factor",
      });
      const tenant = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId: member.userId,
        now: SIGNED_IN,
        factor: "otp_totp",
      });
      const at = { now: SIGNED_IN, adminRpId: APEX };
      const signInChallenge = async () => {
        await sql`delete from identity.passkey_challenges`;
        const challenge = crypto.getRandomValues(new Uint8Array(32));
        await sql`
          insert into identity.passkey_challenges
            (id, user_id, kind, challenge, expires_at, rp_id, user_verification)
          values (${newId()}, null, 'authenticate', ${challenge}, ${after(MINUTE)}, ${APEX}, 'required')
        `;
        return challenge;
      };

      await expect(
        signInWithPasskey(sql, kms, KEY_ARN, {
          ...at,
          ...assertion(key, await signInChallenge()),
        }),
      ).resolves.toEqual({ outcome: "refused" });

      await expect(
        finishOperatorAuthentication(sql, kms, KEY_ARN, {
          opsRpId: APEX,
          now: SIGNED_IN,
          ...assertion(key, await signInChallenge()),
        }),
      ).resolves.toBeNull();

      const second = await beginSecondStepPasskey(sql, kms, KEY_ARN, {
        ...at,
        accessToken: factorless.accessToken,
      });
      if (second.outcome !== "started") {
        throw new Error("staff second step did not start");
      }
      await expect(
        verifySecondStepPasskey(sql, kms, KEY_ARN, {
          ...at,
          accessToken: factorless.accessToken,
          ...assertion(key, second.options.challenge),
        }),
      ).resolves.toEqual({ outcome: "refused" });

      const fresh = await beginFreshPasskey(sql, kms, KEY_ARN, {
        ...at,
        accessToken: tenant.accessToken,
      });
      if (fresh.outcome !== "started") {
        throw new Error("staff fresh check did not start");
      }
      await expect(
        verifyFreshPasskey(sql, kms, KEY_ARN, {
          ...at,
          accessToken: tenant.accessToken,
          ...assertion(key, fresh.options.challenge),
        }),
      ).resolves.toEqual({ outcome: "refused" });

      // The operator fresh check (ops-guard) is this call.
      const operatorCheck = async () => {
        const challenge = await signInChallenge();
        await sql`update identity.passkey_challenges set user_id = ${member.userId}`;
        return verifyPasskeyAssertion(sql, {
          rpId: APEX,
          now: SIGNED_IN,
          ...assertion(key, challenge),
          acceptLegacy: false,
          requireUvFlag: true,
          requireUserVerified: true,
          challengeUserId: member.userId,
          expectedUserId: member.userId,
        });
      };
      await expect(operatorCheck()).resolves.toBeNull();
      // The same call accepts the same key once it is not an app passkey.
      await sql`update identity.passkey_credentials set for_member = false`;
      await expect(operatorCheck()).resolves.toEqual({ userId: member.userId });
    });
  });

  it("an open member step is no fresh staff factor", async () => {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      await setUp(sql, member, SIGNED_IN);
      await expect(open(sql, member, SIGNED_IN)).resolves.toBe(true);
      await expect(
        consumeFreshFactor({
          sql,
          kms,
          keyArn: KEY_ARN,
          accessToken: member.accessToken,
          now: SIGNED_IN,
        }),
      ).resolves.toEqual({ outcome: "not_fresh" });
      await expect(
        readSessionFreshness(sql, kms, KEY_ARN, {
          accessToken: member.accessToken,
          now: SIGNED_IN,
        }),
      ).resolves.toEqual({ fresh: false, recovery: false });
      await expect(open(sql, member, SIGNED_IN)).resolves.toBe(true);
    });
  });
});

describe("resetting app passkeys", () => {
  it("removes them, ends this organisation's app sessions and leaves all staff sign-in", async () => {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      const elsewhere = await signInAs(sql, member.userId, member.email);
      await setUp(sql, member, SIGNED_IN);
      const staffKey = authenticator();
      await insertPasskey(sql, member.userId, staffKey, {
        rpId: "admin.example.test",
        forMember: false,
      });
      await sql`
        insert into identity.totp_credentials (id, user_id, secret, confirmed_at, created_at)
        values (${newId()}, ${member.userId}, ${new Uint8Array(32)}, ${SIGNED_IN}, ${SIGNED_IN})
      `;
      await sql`
        insert into identity.backup_codes (id, user_id, code_hash, used_at, created_at)
        values (${newId()}, ${member.userId}, ${new Uint8Array(32)}, null, ${SIGNED_IN})
      `;
      await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId: member.userId,
        now: SIGNED_IN,
        factor: "otp_totp",
      });
      const actorUserId = newId();
      const mail = new Mail();

      await expect(
        resetMemberPasskeys(
          sql,
          kms,
          KEY_ARN,
          { userId: member.userId, orgId: member.orgId, actorUserId, now: after(MINUTE) },
          mail.deps,
        ),
      ).resolves.toEqual({ removed: 1 });

      await expect(count(sql, member.userId)).resolves.toBe(0);
      await expect(count(sql, member.userId, false)).resolves.toBe(1);
      const left = await sql`
        select
          (select count(*)::int from identity.totp_credentials) as totp,
          (select count(*)::int from identity.backup_codes) as backup
      `;
      expect(left).toEqual([{ totp: 1, backup: 1 }]);
      const sessions = await sql<{ kind: string; org: string | null; ended: boolean }[]>`
        select kind, member_org_id::text as org, revoked_at is not null as ended
        from identity.sessions
      `;
      expect(sessions).toHaveLength(3);
      expect(sessions.filter((s) => s.ended)).toEqual([
        { kind: "member", org: member.orgId, ended: true },
      ]);
      await expect(open(sql, elsewhere, after(MINUTE))).resolves.toBe(false);
      const events = await sql`
        select actor_user_id from identity.second_factor_events
        where event = 'member_passkey_reset'
      `;
      expect(events).toEqual([{ actor_user_id: actorUserId }]);
      expect(mail.sent).toEqual([{ kind: "reset", to: member.email }]);
    });
  });

  it("closes a step open in another organisation and leaves its session and staff checks", async () => {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      const elsewhere = await signInAs(sql, member.userId, member.email);
      const { key } = await setUp(sql, member, SIGNED_IN);
      await confirm(sql, elsewhere, key, SIGNED_IN);
      await expect(open(sql, elsewhere, after(MINUTE))).resolves.toBe(true);
      await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId: member.userId,
        now: SIGNED_IN,
        factor: "otp_totp",
      });
      await sql`
        update identity.sessions set fresh_factor_at = ${SIGNED_IN} where kind <> 'member'
      `;

      await resetMemberPasskeys(
        sql,
        kms,
        KEY_ARN,
        { userId: member.userId, orgId: member.orgId, actorUserId: newId(), now: after(MINUTE) },
        new Mail().deps,
      );

      await expect(open(sql, elsewhere, after(MINUTE))).resolves.toBe(false);
      const sessions = await sql<
        { member: boolean; org: string | null; ended: boolean; fresh: Date | null }[]
      >`
        select kind = 'member' as member, member_org_id::text as org,
               revoked_at is not null as ended, fresh_factor_at as fresh
        from identity.sessions
      `;
      expect(sessions.find((s) => s.org === elsewhere.orgId)).toMatchObject({
        ended: false,
        fresh: null,
      });
      expect(sessions.find((s) => !s.member)).toMatchObject({ ended: false, fresh: SIGNED_IN });
    });
  });

  it("says whether an account has an app passkey, never counting a staff one", async () => {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      await insertPasskey(sql, member.userId, authenticator(), {
        rpId: "admin.example.test",
        forMember: false,
      });
      await expect(hasMemberPasskey(sql, member.userId)).resolves.toBe(false);
      await insertPasskey(sql, member.userId, authenticator(), { rpId: APEX, forMember: true });
      await expect(hasMemberPasskey(sql, member.userId)).resolves.toBe(true);
    });
  });

  it("keeps the set-up and the reset when the notice cannot be sent", async () => {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      const mail = new Mail();
      mail.fail = true;
      await expect(setUp(sql, member, SIGNED_IN, { mail })).resolves.toMatchObject({
        outcome: "set_up",
      });
      await expect(count(sql, member.userId)).resolves.toBe(1);
      await expect(
        resetMemberPasskeys(
          sql,
          kms,
          KEY_ARN,
          { userId: member.userId, orgId: member.orgId, actorUserId: newId(), now: SIGNED_IN },
          mail.deps,
        ),
      ).resolves.toEqual({ removed: 1 });
      await expect(count(sql, member.userId)).resolves.toBe(0);
      expect(mail.logged).toEqual([
        { event: "member_passkey_notice_failed", kind: "member_passkey_added" },
        { event: "member_passkey_notice_failed", kind: "member_passkey_reset" },
      ]);
    });
  });

  it("closing an account deletes its app passkeys", async () => {
    await withSql(async (sql) => {
      const member = await newMember(sql);
      await setUp(sql, member, SIGNED_IN);
      await closeAccount(sql, kms, KEY_ARN, { userId: member.userId, now: after(MINUTE) });
      await expect(count(sql, member.userId)).resolves.toBe(0);
    });
  });
});
