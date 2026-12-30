import { createHash, generateKeyPairSync, sign as signDer } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner, type InvitationMail } from "@community-hub/access";
import { MINOR_LIFE_EVENT_VIEW_FIELDS, MINOR_VIEW_FIELDS } from "@community-hub/contracts/people";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import {
  findOrCreateUserByEmail,
  type OtpMail,
  type SecondFactorNotice,
  type SecondFactorNoticeKind,
} from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { createHousehold, createPerson } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { encodeCbor, type Cbor } from "../../../modules/core/identity/domain/cbor.js";
import { createSession } from "../../../modules/core/identity/infrastructure/session.js";
import { accessRoutes } from "./access-routes.js";
import { authRoutes } from "./auth-routes.js";
import type { Role } from "./checkout.js";
import { compatAuthRoutes } from "./compat/auth-routes.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { invitationRoutes } from "./invitation-routes.js";
import { minorViewRoutes } from "./minor-view-routes.js";
import { opsRoutes } from "./ops-routes.js";
import { secondFactorRoutes } from "./second-factor-routes.js";
import { startServer } from "./server.js";
import { createCompatHarness } from "./test-support/compat-harness.js";
import { generateTotpCode } from "./test-support/second-factor.js";

// The paths of the set-up code chunk together, over HTTP: a reset, an invitation and a first owner,
// each tried by someone who holds only the inbox. Everything is synthetic.
//
// Some set-up goes past the routes. `newOrg` writes the organisation and community rows, and
// `newOrgWithOwner` calls `bootstrapOwner` directly for the first owner. `newOperator` writes an
// operator's grant and passkey and makes the session, because no route makes the first operator in
// a test (the ops suites do the same). `trySetUp` writes a passkey challenge, so that the finish
// route is tried after start has refused. Not every claim uses these: the first-owner test calls
// neither `newOrg` nor `bootstrapOwner`; the product reset, early claim, two-organisation and
// two-reset tests use no operator; and the early claim and leak tests plant no challenge.

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const API_HOSTNAME = "au.api.example.test";
const AUTH_HOSTNAME = "auth.au.example.test";
const OPS_HOSTNAME = "ops.au.example.test";
const OPS_ORIGIN = `https://${OPS_HOSTNAME}`;
const ADMIN_ORIGIN = "https://admin.au.example.test";
const ADMIN_RP_ID = "admin.au.example.test";
const PORT = 18498;
const REQUEST_ID = "99999999-9999-4999-8999-999999999999";
const COOKIE = "__Host-ops_at";
const TICKET = "SUP-1234";
const CODE_SHAPE = /^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/;

const pem = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "../certs/rds-ap-southeast-2-bundle.pem"),
  "utf8",
);
const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};
type Scope = { orgId: string; communityId: string };
type Org = Scope & { slug: string };
type Answer = { status: number; text: string };
/** A full admin session: a second factor is set up and used. */
type Staff = { userId: string; email: string; token: string; secret: string };
type Invitation = { invitationId: string; token: string; code: string };
type Operator = { userId: string; token: string; credential: Credential };
type Credential = { id: Uint8Array; sign: (data: Uint8Array) => Uint8Array };

function envFor(): ServiceEnv {
  const read = readServiceEnv(
    {
      PORT: String(PORT),
      PGPORT: "5432",
      AWS_REGION: "ap-southeast-2",
      NODE_ENV: "test",
      COMMUNITY_HUB_ENVIRONMENT: "staging",
      API_HOSTNAME,
      AUTH_HOSTNAME,
      WEBHOOKS_HOSTNAME: "webhooks.au.example.test",
      OPS_HOSTNAME,
      PGHOST: "127.0.0.1",
      PGDATABASE: "hub_product_only",
      PGUSER_APP: "app",
      PGUSER_IDENTITY: "identity",
      PGUSER_PLATFORM: "platform",
      PGPASSWORD_APP: "pw-app",
      PGPASSWORD_IDENTITY: "pw-identity",
      PGPASSWORD_PLATFORM: "pw-platform",
      ENVELOPE_KEY_ARN: KEY_ARN,
      APP_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:app",
      IDENTITY_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:identity",
      PLATFORM_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:platform",
    },
    pem,
  );
  if (!read.ok) {
    throw new Error("synthetic env");
  }
  return read.env;
}

// A well formed "none" attestation of a new user-verified passkey on the admin's rp_id, so passkey
// finish is refused for the session's sake and not for the shape of the answer.
function passkeyAttestation(challenge: Uint8Array) {
  const jwk = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({
    format: "jwk",
  });
  const coseKey = encodeCbor(
    new Map<Cbor, Cbor>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, new Uint8Array(Buffer.from(jwk.x ?? "", "base64url"))],
      [-3, new Uint8Array(Buffer.from(jwk.y ?? "", "base64url"))],
    ]),
  );
  const credentialId = Buffer.from(newId());
  const authData = Buffer.concat([
    createHash("sha256").update(ADMIN_RP_ID).digest(),
    Buffer.from([0x45, 0, 0, 0, 0]),
    Buffer.alloc(16),
    Buffer.from([0, credentialId.length]),
    credentialId,
    coseKey,
  ]);
  const clientData = JSON.stringify({
    type: "webauthn.create",
    challenge: Buffer.from(challenge).toString("base64url"),
    origin: ADMIN_ORIGIN,
  });
  return {
    clientDataJSON: Buffer.from(clientData).toString("base64url"),
    attestationObject: Buffer.from(
      encodeCbor(
        new Map<Cbor, Cbor>([
          ["fmt", "none"],
          ["attStmt", new Map<Cbor, Cbor>()],
          ["authData", new Uint8Array(authData)],
        ]),
      ),
    ).toString("base64url"),
  };
}

function newCredential(): { cose: Uint8Array; credential: Credential } {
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
    cose,
    credential: {
      id: new Uint8Array(Buffer.from(newId())),
      sign: (data) =>
        new Uint8Array(
          signDer("sha256", Buffer.from(data), { key: privateKey, dsaEncoding: "der" }),
        ),
    },
  };
}

// A user-verified answer to a passkey challenge, the operator's on the ops host unless named.
function assertionFor(
  credential: Credential,
  challenge: string,
  rpId = OPS_HOSTNAME,
  origin = OPS_ORIGIN,
) {
  const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin }));
  const authData = Buffer.concat([
    createHash("sha256").update(rpId).digest(),
    Buffer.from([0x05, 0, 0, 0, 0]),
  ]);
  const signature = credential.sign(
    Buffer.concat([authData, createHash("sha256").update(clientData).digest()]),
  );
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
  return {
    credentialId: b64(credential.id),
    clientDataJSON: b64(clientData),
    authenticatorData: b64(authData),
    signature: b64(signature),
  };
}

/** A code, or any text that may hold one, without its dashes, spaces and case. */
function normalised(text: string): string {
  return text.replace(/[\s-]/g, "").toUpperCase();
}

/** The names of the sources whose text holds any of the codes. It never returns a code. */
function sourcesHolding(sources: ReadonlyMap<string, string>, codes: Iterable<string>): string[] {
  const needles = [...codes].map(normalised);
  return [...sources]
    .filter(([, text]) => {
      const hay = normalised(text);
      return needles.some((needle) => hay.includes(needle));
    })
    .map(([name]) => name);
}

// A row or a log entry as text. Bytes are read as text, so a code stored raw would show, and an
// error gives its name, message, stack and cause, which JSON alone would drop.
function asText(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (entry instanceof Error) {
      const { name, message, stack, cause } = entry;
      return { ...entry, name, message, stack, cause };
    }
    const bytes = entry as { type?: unknown; data?: unknown } | null;
    return bytes?.type === "Buffer" && Array.isArray(bytes.data)
      ? Buffer.from(bytes.data as number[]).toString("utf8")
      : entry;
  });
}

describe("set-up codes for resets and invitees, the paths together", { timeout: 120_000 }, () => {
  const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
  const roleUrl = (role: "app" | "identity" | "platform") =>
    `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;
  const identity = createPlaintextIdentitySql(roleUrl("identity"));
  const platform = createPlaintextPlatformSql(roleUrl("platform"));
  const app = createPlaintextAppSql(roleUrl("app"));
  const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  const kms = createLocalKmsPort();
  // The parish app's own sign-in, on the same database and the same KMS.
  const member = createCompatHarness({
    createLocalKmsPort: () => kms,
    createPlaintextDirectSql,
    createPlaintextAppSql,
    createPlaintextIdentitySql,
    createPlaintextPlatformSql,
  });

  const logLines: string[] = [];
  const mails: string[] = [];
  const notices: { to: string; kind: SecondFactorNoticeKind }[] = [];
  const issued = new Set<string>();
  const userIds = new Set<string>();
  let lastEmailCode = "";
  let lastLink = "";
  let sequence = 0;
  let server: Server;
  let restoreOutput: () => void = () => undefined;

  const otpMail: OtpMail = {
    send(input) {
      lastEmailCode = input.code;
      mails.push(JSON.stringify(input));
      return Promise.resolve();
    },
  };
  const invitationMail: InvitationMail = {
    send(input) {
      lastLink = input.link;
      mails.push(JSON.stringify(input));
      return Promise.resolve();
    },
  };
  const notice: SecondFactorNotice = {
    send(input) {
      notices.push(input);
      return Promise.resolve();
    },
  };

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  function routeLog(message: string, fields?: unknown): void {
    logLines.push(asText({ message, fields }));
  }

  function captureOutput(): () => void {
    const consoleMethods = ["log", "info", "warn", "error", "debug"] as const;
    const originals = consoleMethods.map((name) => [name, console[name]] as const);
    for (const [name, original] of originals) {
      console[name] = (...args: unknown[]) => {
        logLines.push(args.map((arg) => (typeof arg === "string" ? arg : asText(arg))).join(" "));
        original(...args);
      };
    }
    const streams = [process.stdout, process.stderr].map((stream) => {
      const write = stream.write;
      stream.write = ((...args: Parameters<typeof write>) => {
        logLines.push(Buffer.from(args[0]).toString("utf8"));
        return write.apply(stream, args);
      }) as typeof write;
      return [stream, write] as const;
    });
    return () => {
      for (const [name, original] of originals) {
        console[name] = original;
      }
      for (const [stream, write] of streams) {
        stream.write = write;
      }
    };
  }

  async function post(
    hostname: string,
    pathname: string,
    body: unknown,
    headers: Record<string, string> = {},
  ): Promise<Answer> {
    const response = await fetch(`http://127.0.0.1:${PORT}${pathname}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": hostname,
        ...headers,
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, text: await response.text() };
  }

  const bearer = (token?: string): Record<string, string> =>
    token === undefined ? {} : { authorization: `Bearer ${token}` };
  const api = (pathname: string, body: unknown, token?: string) =>
    post(API_HOSTNAME, pathname, body, bearer(token));
  const auth = (pathname: string, body: unknown, token?: string) =>
    post(AUTH_HOSTNAME, pathname, body, bearer(token));

  function uniqueSlug(prefix: string): string {
    sequence += 1;
    return `${prefix}${sequence}${newId().replace(/-/g, "").slice(16, 28)}`;
  }

  const uniqueEmail = (prefix: string) => `${uniqueSlug(prefix)}@example.test`;

  // Every code a route answers with is kept, to be searched for at the end.
  function codeFrom(answer: Answer, status: number): string {
    expect(answer.status).toBe(status);
    const { code } = JSON.parse(answer.text) as { code: string };
    expect(CODE_SHAPE.test(code)).toBe(true);
    issued.add(code);
    return code;
  }

  // ---- The admin's sign-in and set-up, as the browser does it. ----

  async function emailSignIn(
    email: string,
  ): Promise<{ token: string; setupCodeRequired: boolean; secondFactor: string }> {
    expect((await auth("/v1/auth/email-otp/start", { email })).status).toBe(204);
    const verified = await auth("/v1/auth/email-otp/verify", { email, code: lastEmailCode });
    expect(verified.status).toBe(200);
    const body = JSON.parse(verified.text) as {
      accessToken: string;
      setupCodeRequired: boolean;
      secondFactor: string;
    };
    return { ...body, token: body.accessToken };
  }

  async function setUpApp(email: string, token: string): Promise<Staff> {
    const started = await auth("/v1/auth/second-factor/totp/start", {}, token);
    expect(started.status).toBe(200);
    const { secret } = JSON.parse(started.text) as { secret: string };
    const confirmed = await auth(
      "/v1/auth/second-factor/totp/confirm",
      { code: generateTotpCode(secret, new Date()) },
      token,
    );
    expect(confirmed.status).toBe(200);
    const session = JSON.parse(confirmed.text) as { userId: string; accessToken: string };
    userIds.add(session.userId);
    return { userId: session.userId, email, token: session.accessToken, secret };
  }

  async function newStaff(email: string): Promise<Staff> {
    const signedIn = await emailSignIn(email);
    return setUpApp(email, signedIn.token);
  }

  // Set-up used this 30 second step, so the check is answered with the next one. Once per person.
  async function freshCheck(person: Staff): Promise<void> {
    const code = generateTotpCode(person.secret, new Date(Date.now() + 30_000));
    const checked = await auth("/v1/auth/second-factor/fresh", { code }, person.token);
    expect(checked.status).toBe(204);
  }

  const enterSetupCode = async (token: string, code: string) =>
    (await auth("/v1/auth/second-factor/setup-code", { code }, token)).status;

  // Every way to set up a first factor, app first and then passkey, start and finish. The passkey
  // challenge is planted, so finish is tried even though start refused to make one.
  async function trySetUp(userId: string, token: string): Promise<number[]> {
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    await direct`
      insert into identity.passkey_challenges (
        id, user_id, kind, challenge, expires_at, rp_id, user_verification
      ) values (
        ${newId()}, ${userId}, 'register', ${challenge},
        ${new Date(Date.now() + 300_000)}, ${ADMIN_RP_ID}, 'required'
      )
    `;
    const attempts = [
      ["/v1/auth/second-factor/totp/start", {}],
      ["/v1/auth/second-factor/totp/confirm", { code: "000000" }],
      ["/v1/auth/passkey/register/options", {}],
      ["/v1/auth/passkey/register/verify", passkeyAttestation(challenge)],
    ] as const;
    const statuses: number[] = [];
    for (const [pattern, body] of attempts) {
      statuses.push((await auth(pattern, body, token)).status);
    }
    return statuses;
  }

  // ---- Organisations, invitations and roles. ----

  async function newOrg(): Promise<Org> {
    const orgId = newId();
    const communityId = newId();
    const slug = uniqueSlug("org");
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}, ${slug}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}, ${orgId}, ${slug}, 'au')
      `;
    });
    const planKey = `plan_${orgId.slice(-8)}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: [
        { key: "people.directory", limit: null },
        { key: "people.households", limit: null },
      ],
    });
    await assignPlan(platform, { organisationId: orgId, planKey, now: new Date() });
    return { orgId, communityId, slug };
  }

  const inScope = <T>(org: Org, run: Parameters<typeof withAppTransaction<T>>[2]) =>
    withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, org, run));

  async function newOrgWithOwner(): Promise<{ org: Org; owner: Staff }> {
    const org = await newOrg();
    const owner = await newStaff(uniqueEmail("owner"));
    await inScope(org, (tx) =>
      bootstrapOwner(tx, { now: new Date(), userId: owner.userId, actorUserId: owner.userId }),
    );
    return { org, owner };
  }

  const linkToken = () => lastLink.slice(lastLink.lastIndexOf("#invite=") + "#invite=".length);

  async function invite(
    org: Org,
    inviter: Staff,
    email: string,
    roleKey: string,
  ): Promise<Invitation> {
    const created = await api(
      "/v1/access/invitations/create",
      { communitySlug: org.slug, email, roleKey },
      inviter.token,
    );
    const code = codeFrom(created, 201);
    const { invitationId } = JSON.parse(created.text) as { invitationId: string };
    return { invitationId, token: linkToken(), code };
  }

  async function resend(org: Org, inviter: Staff, invitationId: string): Promise<Invitation> {
    const answer = await api(
      "/v1/access/invitations/resend",
      { communitySlug: org.slug, invitationId },
      inviter.token,
    );
    return { invitationId, token: linkToken(), code: codeFrom(answer, 200) };
  }

  const accept = (token: string, code: string, session: string) =>
    api("/v1/invitations/accept", { token, code }, session);

  const CODE_REFUSED = { status: 403, text: '{"error":"invitation_code_invalid"}' };

  // A well formed code that is not this one.
  const wrongCode = (code: string) => (code.startsWith("A") ? "B" : "A") + code.slice(1);

  async function join(org: Org, inviter: Staff, prefix: string): Promise<Staff> {
    const email = uniqueEmail(prefix);
    const invitation = await invite(org, inviter, email, "staff");
    const person = await newStaff(email);
    expect((await accept(invitation.token, invitation.code, person.token)).status).toBe(200);
    return person;
  }

  async function grantCount(org: Org): Promise<number> {
    const rows = await inScope(
      org,
      (tx) => tx<{ n: number }[]>`
        select (
          (select count(*) from app.organisation_role_grants) +
          (select count(*) from app.community_role_grants)
        )::int as n
      `,
    );
    return rows[0]!.n;
  }

  // ---- Resets, by the admin and by support. ----

  async function productReset(org: Org, resetter: Staff, userId: string): Promise<string> {
    await freshCheck(resetter);
    return codeFrom(
      await api(
        "/v1/access/second-factor/reset",
        { communitySlug: org.slug, userId },
        resetter.token,
      ),
      200,
    );
  }

  // An operator has no route to their first grant, so this is the ops suites' own fixture.
  async function newOperator(roleKey: string): Promise<Operator> {
    const { userId } = await findOrCreateUserByEmail(identity, kms, KEY_ARN, {
      email: uniqueEmail("operator"),
    });
    userIds.add(userId);
    const now = new Date();
    const hourAgo = new Date(now.getTime() - 3_600_000);
    await direct`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at,
        enrolment_expires_at, activated_at, revoked_at
      ) values (
        ${newId()}, ${userId}, ${roleKey}, ${Buffer.from(newId())},
        ${hourAgo}, ${hourAgo}, ${hourAgo}, ${null}
      )
    `;
    const { cose, credential } = newCredential();
    await direct`
      insert into identity.passkey_credentials (
        id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
      ) values (
        ${newId()}, ${userId}, ${Buffer.from(credential.id)}, ${Buffer.from(cose)},
        0, ${OPS_HOSTNAME}, true, ${now}
      )
    `;
    const session = await createSession(identity, kms, KEY_ARN, {
      userId,
      now,
      kind: "operator",
      absoluteExpiresAt: new Date(now.getTime() + 8 * 3_600_000),
    });
    return { userId, token: session.accessToken, credential };
  }

  // An ops action that needs a fresh passkey answer: the options route, then the action.
  async function opsCall(
    operator: Operator,
    pathname: string,
    body: Record<string, unknown>,
  ): Promise<Answer> {
    const headers = { origin: OPS_ORIGIN, cookie: `${COOKIE}=${operator.token}` };
    const options = await post(OPS_HOSTNAME, `${pathname}/options`, {}, headers);
    expect(options.status).toBe(200);
    const { challenge } = JSON.parse(options.text) as { challenge: string };
    return post(
      OPS_HOSTNAME,
      pathname,
      {
        ...body,
        ticketReference: TICKET,
        assertion: assertionFor(operator.credential, challenge),
      },
      headers,
    );
  }

  async function supportReset(operator: Operator, email: string): Promise<string> {
    return codeFrom(await opsCall(operator, "/v1/ops/second-factor/reset", { email }), 200);
  }

  // ---- What is read back. ----

  async function markedAt(userId: string): Promise<string | null> {
    const rows = await identity<{ at: string | null }[]>`
      select setup_code_required_at::text as at from identity.users where id = ${userId}
    `;
    return rows[0]?.at ?? null;
  }

  async function factorCount(userId: string): Promise<number> {
    const rows = await direct<{ n: number }[]>`
      select (
        (select count(*) from identity.totp_credentials
          where user_id = ${userId} and confirmed_at is not null) +
        (select count(*) from identity.passkey_credentials where user_id = ${userId})
      )::int as n
    `;
    return rows[0]!.n;
  }

  const setupCodeRows = async (userId: string): Promise<number> => {
    const rows = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.setup_codes where user_id = ${userId}
    `;
    return rows[0]!.n;
  };

  const sessionRows = async (userId: string): Promise<string[]> =>
    (
      await direct<{ row: string }[]>`
        select concat_ws(':', id::text, kind, coalesce(revoked_at::text, 'live')) as row
        from identity.sessions where user_id = ${userId} order by 1
      `
    ).map((entry) => entry.row);

  async function newChild(org: Org): Promise<string> {
    return inScope(org, async (tx) => {
      const household = await createHousehold(tx, kms, KEY_ARN, {
        now: new Date(),
        label: null,
        actorUserId: null,
      });
      const child = await createPerson(tx, kms, KEY_ARN, {
        now: new Date(),
        declaredAdult: false,
        householdId: household.householdId,
        dateOfBirth: "2018-03-02",
        givenName: "Kid",
        familyName: "Synthetic",
        email: null,
        phone: null,
        actorUserId: null,
        source: "manual",
      });
      return child.personId;
    });
  }

  const openChildField = (org: Org, personId: string, session: string) =>
    api(
      "/v1/people/minors/view",
      { communitySlug: org.slug, personId, field: "dateOfBirth" },
      session,
    );

  async function collectSources(
    sql: Pick<typeof direct, "unsafe"> = direct,
  ): Promise<Map<string, string>> {
    const sources = new Map<string, string>([
      ["log lines", [...logLines, asText(member.logs)].join("\n")],
      ["emails", [...mails, asText(member.sent), asText(member.deleted)].join("\n")],
      ["notices", asText(notices)],
    ]);
    // Every audit row, identity event and operator event, every other row beside them, and the
    // product's invitations, outbox and notices.
    const tables = await sql.unsafe<{ name: string }[]>(`
      select format('%I.%I', table_schema, table_name) as name
      from information_schema.tables
      where table_type = 'BASE TABLE' and (
        table_schema = 'identity'
        or table_schema = 'platform'
        or table_name = 'audit_events'
        or (table_schema, table_name) = ('app', 'invitations')
        or (table_schema, table_name) = ('app', 'outbox')
        or (table_schema, table_name) = ('app', 'notices')
      )
    `);
    for (const { name } of tables) {
      sources.set(name, asText(await sql.unsafe(`select * from ${name}`)));
    }
    return sources;
  }

  // Puts one row holding the code into a table, whatever the table's rules. Only for use inside a
  // transaction that is rolled back: it drops checks, turns off triggers and empties the table.
  async function plantRow(
    tx: Pick<typeof direct, "unsafe">,
    table: string,
    code: string,
  ): Promise<void> {
    await tx.unsafe("set local session_replication_role = replica");
    const checks = await tx.unsafe<{ name: string }[]>(
      `select quote_ident(conname) as name from pg_constraint
       where conrelid = $1::text::regclass and contype = 'c'`,
      [table],
    );
    for (const { name } of checks) {
      await tx.unsafe(`alter table ${table} drop constraint ${name}`);
    }
    type Column = {
      name: string;
      schema: string;
      type: string;
      length: number | null;
      required: boolean;
    };
    const columns = await tx.unsafe<Column[]>(
      `select quote_ident(column_name) as name, udt_schema as schema, udt_name as type,
              character_maximum_length as length,
              (is_nullable = 'NO' and column_default is null and is_identity = 'NO'
                and is_generated = 'NEVER') as required
       from information_schema.columns
       where format('%I.%I', table_schema, table_name) = $1
       order by ordinal_position`,
      [table],
    );
    let holder = columns.find(
      (column) =>
        ["text", "varchar", "bytea", "jsonb"].includes(column.type) &&
        (column.length === null || column.length >= code.length),
    );
    if (holder === undefined) {
      await tx.unsafe(`alter table ${table} add column leak_probe text`);
      holder = {
        name: "leak_probe",
        schema: "pg_catalog",
        type: "text",
        length: null,
        required: false,
      };
    }
    const filled = [...columns.filter((column) => column.required && column !== holder), holder];
    const values: string[] = [];
    for (const column of filled) {
      values.push(await valueFor(tx, column, code));
    }
    await tx.unsafe(`delete from ${table}`);
    await tx.unsafe(
      `insert into ${table} (${filled.map((column) => column.name).join(", ")})
       values (${filled
         .map((column, i) => `$${i + 1}::text::"${column.schema}"."${column.type}"`)
         .join(", ")})`,
      values,
    );
  }

  // A value of the column's type, as text. Every type that can hold text holds the code.
  async function valueFor(
    tx: Pick<typeof direct, "unsafe">,
    column: { schema: string; type: string; length: number | null },
    code: string,
  ): Promise<string> {
    if (column.type.startsWith("_")) {
      return "{}";
    }
    switch (column.type) {
      case "uuid":
        return newId();
      case "bytea":
        return `\\x${Buffer.from(code).toString("hex")}`;
      case "json":
      case "jsonb":
        return JSON.stringify({ code });
      case "int2":
      case "int4":
      case "int8":
      case "numeric":
        return "1";
      case "bool":
        return "false";
      case "date":
      case "timestamp":
      case "timestamptz":
        return new Date().toISOString();
      case "text":
      case "varchar":
      case "bpchar":
      case "citext":
        return code.slice(0, column.length ?? code.length);
      default: {
        const rows = await tx.unsafe<{ first: string }[]>(
          `select (enum_range(null::"${column.schema}"."${column.type}"))[1]::text as first`,
        );
        return rows[0]!.first;
      }
    }
  }

  // A code of the right shape that no route made.
  function madeUpCode(): string {
    const letters = [...crypto.getRandomValues(new Uint8Array(16))].map(
      (byte) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[byte % 32],
    );
    return (letters.join("").match(/.{4}/g) ?? []).join("-");
  }

  // Every other route that takes a session, and every other way to a child's details, tried with the
  // session that holds only the inbox. Only the two challenge routes answer: a challenge is no use
  // without a passkey of the person's, and there is none.
  async function tryEveryOtherRoute(
    org: Org,
    childId: string,
    token: string,
    invitationToken: string,
  ): Promise<void> {
    const refused = async (hostname: string, pathname: string, body: unknown) => {
      const answer = await post(hostname, pathname, body, bearer(token));
      expect({ pathname, status: answer.status }).toEqual({ pathname, status: 401 });
    };
    const challengeFrom = async (pathname: string): Promise<string> => {
      const answer = await auth(pathname, {}, token);
      expect({ pathname, status: answer.status }).toEqual({ pathname, status: 200 });
      return (JSON.parse(answer.text) as { challenge: string }).challenge;
    };
    const assertion = (challenge: string) =>
      assertionFor(newCredential().credential, challenge, ADMIN_RP_ID, ADMIN_ORIGIN);
    const randomText = () =>
      Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");

    // This session was given no refresh token, and its access token is not one.
    await refused(AUTH_HOSTNAME, "/v1/auth/session/refresh", { refreshToken: token });

    await refused(AUTH_HOSTNAME, "/v1/auth/second-factor/verify", {
      method: "totp",
      code: "000000",
    });
    await refused(AUTH_HOSTNAME, "/v1/auth/second-factor/verify", {
      method: "backup_code",
      code: madeUpCode(),
    });
    const second = await challengeFrom("/v1/auth/second-factor/passkey/options");
    await refused(AUTH_HOSTNAME, "/v1/auth/second-factor/passkey/verify", assertion(second));
    const signIn = await challengeFrom("/v1/auth/passkey/authenticate/options");
    await refused(AUTH_HOSTNAME, "/v1/auth/passkey/authenticate/verify", assertion(signIn));

    await refused(AUTH_HOSTNAME, "/v1/auth/second-factor/fresh", { code: "000000" });
    await refused(AUTH_HOSTNAME, "/v1/auth/second-factor/fresh/passkey/options", {});
    await refused(AUTH_HOSTNAME, "/v1/auth/second-factor/fresh/passkey/verify", assertion(second));
    await refused(AUTH_HOSTNAME, "/v1/auth/second-factor/backup-codes", {});
    await refused(AUTH_HOSTNAME, "/v1/auth/second-factor/totp/remove", {});
    await refused(AUTH_HOSTNAME, "/v1/auth/second-factor/passkeys/remove", { passkeyId: newId() });
    await refused(AUTH_HOSTNAME, "/v1/auth/support-session/claim", { code: randomText() });

    for (const field of MINOR_VIEW_FIELDS) {
      await refused(API_HOSTNAME, "/v1/people/minors/view", {
        communitySlug: org.slug,
        personId: childId,
        field,
      });
    }
    for (const field of MINOR_LIFE_EVENT_VIEW_FIELDS) {
      await refused(API_HOSTNAME, "/v1/people/minors/life-events/view", {
        communitySlug: org.slug,
        personId: childId,
        lifeEventId: newId(),
        field,
      });
    }

    // Accept with no code is a bad request before any session is read.
    expect((await api("/v1/invitations/accept", { token: invitationToken }, token)).status).toBe(
      400,
    );
  }

  // The inbox only, then the set-up code only, then both codes. Used for both kinds of reset.
  async function inboxThenBothCodes(
    reset: (org: Org, owner: Staff, person: Staff) => Promise<string>,
  ): Promise<void> {
    const { org, owner } = await newOrgWithOwner();
    const person = await join(org, owner, "person");
    const invitation = await invite(org, owner, person.email, "community_admin");
    const childId = await newChild(org);
    const before = await grantCount(org);

    const setupCode = await reset(org, owner, person);
    expect((await openChildField(org, childId, person.token)).status).toBe(401);

    // The inbox only: the email code and the link.
    const inbox = await emailSignIn(person.email);
    expect(inbox.setupCodeRequired).toBe(true);
    expect(await trySetUp(person.userId, inbox.token)).toEqual([403, 403, 403, 403]);
    for (const code of [invitation.code, wrongCode(invitation.code)]) {
      expect((await accept(invitation.token, code, inbox.token)).status).toBe(401);
    }
    expect((await openChildField(org, childId, inbox.token)).status).toBe(401);
    expect(inbox).not.toHaveProperty("refreshToken");
    await tryEveryOtherRoute(org, childId, inbox.token, invitation.token);
    expect(await factorCount(person.userId)).toBe(0);
    expect(await grantCount(org)).toBe(before);
    expect(await markedAt(person.userId)).not.toBeNull();

    // The set-up code alone: they can sign in, and cannot accept.
    const again = await emailSignIn(person.email);
    expect(await enterSetupCode(again.token, setupCode)).toBe(204);
    const signedIn = await setUpApp(person.email, again.token);
    expect(
      (await api("/v1/invitations/accept", { token: invitation.token }, signedIn.token)).status,
    ).toBe(400);
    for (const code of [wrongCode(invitation.code), setupCode]) {
      expect(await accept(invitation.token, code, signedIn.token)).toEqual(CODE_REFUSED);
    }
    expect((await openChildField(org, childId, signedIn.token)).status).toBe(403);
    expect(await grantCount(org)).toBe(before);

    // Both codes: they join, and only now does the child's field open.
    expect((await accept(invitation.token, invitation.code, signedIn.token)).status).toBe(200);
    expect(await grantCount(org)).toBe(before + 1);
    await freshCheck(signedIn);
    expect((await openChildField(org, childId, signedIn.token)).status).toBe(200);
  }

  beforeAll(async () => {
    // Its own client: the migrator changes how a client sends dates.
    const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      await applyProductMigrations(migration);
    } finally {
      await migration.end({ timeout: 1 });
    }
    await identity`delete from identity.identity_keys`;
    restoreOutput = captureOutput();
    member.setRoutes(compatAuthRoutes(member.compatDeps, member.handlers));
    const now = () => new Date();
    const authDeps = {
      checkout,
      kms,
      keyArn: KEY_ARN,
      mail: otpMail,
      notice,
      now,
      authHostname: AUTH_HOSTNAME,
      adminOrigin: ADMIN_ORIGIN,
      log: routeLog,
    };
    const apiDeps = {
      checkout,
      kms,
      keyArn: KEY_ARN,
      now,
      apiHostname: API_HOSTNAME,
      adminOrigin: ADMIN_ORIGIN,
      log: routeLog,
      guardLog: routeLog,
    };
    server = startServer({
      env: envFor(),
      routes: [
        ...authRoutes(authDeps),
        ...secondFactorRoutes(authDeps),
        ...accessRoutes({ ...apiDeps, notice }),
        ...invitationRoutes({ ...apiDeps, mail: invitationMail }),
        ...minorViewRoutes(apiDeps),
        ...opsRoutes({
          checkout,
          appCheckout: checkout,
          kms,
          keyArn: KEY_ARN,
          mail: otpMail,
          now,
          opsHostname: OPS_HOSTNAME,
          log: routeLog,
          notice,
          adminOrigin: ADMIN_ORIGIN,
        }),
      ],
    });
    await new Promise<void>((resolve, reject) => {
      if (server.listening) {
        resolve();
        return;
      }
      server.once("listening", () => resolve());
      server.once("error", reject);
    });
  }, 120_000);

  afterAll(async () => {
    restoreOutput();
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
    // Other suites clear identity.users, and a row that refers to a user would block that.
    const ids = [...userIds];
    await direct.unsafe(
      `delete from identity.support_reset_records where operator_event_id in (
         select id from identity.operator_events
         where user_id = any($1::uuid[]) or target_user_id = any($1::uuid[]))`,
      [ids],
    );
    for (const table of [
      "second_factor_events",
      "operator_events",
      "setup_codes",
      "operator_grants",
      "backup_codes",
      "totp_credentials",
      "passkey_credentials",
      "passkey_challenges",
      "sessions",
      "otp_challenges",
      "invitation_emails",
      "users",
      "identity_keys",
    ]) {
      await direct.unsafe(`delete from identity.${table}`);
    }
    await member.stop();
    await Promise.all([identity, platform, app, direct].map((sql) => sql.end({ timeout: 1 })));
  }, 120_000);

  it("R2, product reset: the inbox alone gets nothing, and only both codes give the role", async () => {
    await inboxThenBothCodes((org, owner, person) => productReset(org, owner, person.userId));
  });

  it("R2, support reset: the inbox alone gets nothing, and only both codes give the role", async () => {
    const operator = await newOperator("platform_security");
    await inboxThenBothCodes((_org, _owner, person) => supportReset(operator, person.email));
  });

  it("early claim: a factor set up before the invitation does not accept it without its code", async () => {
    const { org, owner } = await newOrgWithOwner();
    const email = uniqueEmail("early");
    const claimant = await newStaff(email);
    const invitation = await invite(org, owner, email, "staff");
    const before = await grantCount(org);

    expect(
      (await api("/v1/invitations/accept", { token: invitation.token }, claimant.token)).status,
    ).toBe(400);
    expect((await accept(invitation.token, "", claimant.token)).status).toBe(400);
    expect(await accept(invitation.token, wrongCode(invitation.code), claimant.token)).toEqual(
      CODE_REFUSED,
    );
    expect(await grantCount(org)).toBe(before);

    // A resend replaces the code; only the new one accepts.
    const resent = await resend(org, owner, invitation.invitationId);
    expect(await accept(resent.token, invitation.code, claimant.token)).toEqual(CODE_REFUSED);
    expect(await grantCount(org)).toBe(before);
    expect((await accept(resent.token, resent.code, claimant.token)).status).toBe(200);
    expect(await grantCount(org)).toBe(before + 1);
  });

  it("two organisations: an invitation from another neither opens nor disturbs the set-up", async () => {
    const y = await newOrgWithOwner();
    const x = await newOrgWithOwner();
    const person = await join(y.org, y.owner, "both");
    const codeY = await productReset(y.org, y.owner, person.userId);
    const waiting = await emailSignIn(person.email);
    expect(waiting.setupCodeRequired).toBe(true);
    const sessions = await sessionRows(person.userId);
    const marked = await markedAt(person.userId);

    const fromX = await invite(x.org, x.owner, person.email, "staff");
    expect(await sessionRows(person.userId)).toEqual(sessions);
    expect(await enterSetupCode(waiting.token, fromX.code)).toBe(400);
    expect(await markedAt(person.userId)).toBe(marked);
    expect(await trySetUp(person.userId, waiting.token)).toEqual([403, 403, 403, 403]);

    expect(await enterSetupCode(waiting.token, codeY)).toBe(204);
    const signedIn = await setUpApp(person.email, waiting.token);
    expect((await accept(fromX.token, fromX.code, signedIn.token)).status).toBe(200);
  });

  it("two resets by two admins: only the second code works, and the person is marked once", async () => {
    const { org, owner } = await newOrgWithOwner();
    const admin = await join(org, owner, "admin");
    const granted = await api(
      "/v1/access/grants",
      { communitySlug: org.slug, userId: admin.userId, roleKey: "org_admin" },
      owner.token,
    );
    expect(granted.status).toBe(200);
    const person = await join(org, owner, "twice");

    const first = await productReset(org, owner, person.userId);
    const marked = await markedAt(person.userId);
    expect(marked).not.toBeNull();
    const second = await productReset(org, admin, person.userId);
    expect(await markedAt(person.userId)).toBe(marked);
    expect(await setupCodeRows(person.userId)).toBe(1);

    const session = await emailSignIn(person.email);
    expect(await enterSetupCode(session.token, first)).toBe(400);
    expect(await trySetUp(person.userId, session.token)).toEqual([403, 403, 403, 403]);
    expect(await enterSetupCode(session.token, second)).toBe(204);
    await setUpApp(person.email, session.token);
    expect(await markedAt(person.userId)).toBeNull();
  });

  it("first owner: a person who only used the app cannot set up a factor without the set-up code", async () => {
    const world = await member.world("first-owner");
    const email = member.address();
    await member.contact(world, { email });
    const { userId } = await member.signIn(world, email);
    userIds.add(userId);
    expect(await markedAt(userId)).toBeNull();

    const admin = await newOperator("platform_admin");
    const slug = uniqueSlug("first").toLowerCase();
    const created = await opsCall(admin, "/v1/ops/communities/create", {
      organisation: { new: { name: "Synthetic Parish", slug, several: false } },
      community: { name: "Synthetic Parish", slug, typeKey: "church" },
      ownerEmail: email,
      billingMode: "invoiced",
    });
    expect(created.status).toBe(200);
    expect(JSON.parse(created.text)).toMatchObject({ owner: "marked" });
    expect(await markedAt(userId)).not.toBeNull();

    const session = await emailSignIn(email);
    expect(session.setupCodeRequired).toBe(true);
    expect(await trySetUp(userId, session.token)).toEqual([403, 403, 403, 403]);
    expect(await factorCount(userId)).toBe(0);

    const security = await newOperator("platform_security");
    const code = codeFrom(
      await opsCall(security, "/v1/ops/second-factor/setup-code", { email }),
      200,
    );
    expect(await enterSetupCode(session.token, code)).toBe(204);
    await setUpApp(email, session.token);
  });

  it("the search finds a code in every place it looks", async () => {
    const code = madeUpCode();
    const found = async (sql?: Pick<typeof direct, "unsafe">) =>
      sourcesHolding(await collectSources(sql), [code]);

    // The places, listed apart from the search's own query.
    const rows = await direct<{ name: string }[]>`
      select format('%I.%I', schemaname, tablename) as name
      from pg_tables where schemaname in ('identity', 'platform')
    `;
    const tables = [
      "app.audit_events",
      "app.invitations",
      "app.outbox",
      "app.notices",
      ...rows.map((row) => row.name),
    ];
    expect(tables).toEqual(
      expect.arrayContaining([
        "identity.second_factor_events",
        "identity.operator_events",
        "identity.setup_codes",
        "platform.organisations",
      ]),
    );
    expect([...(await collectSources()).keys()].sort()).toEqual(
      ["log lines", "emails", "notices", ...tables].sort(),
    );

    const lists: [string, unknown[]][] = [
      ["log lines", logLines],
      ["log lines", member.logs],
      ["emails", mails],
      ["emails", member.sent],
      ["emails", member.deleted],
      ["notices", notices],
    ];
    for (const [name, list] of lists) {
      list.push(code);
      try {
        expect(await found()).toEqual([name]);
      } finally {
        list.pop();
      }
    }

    // A code inside an error, and inside its cause: in a route's log fields, then printed. The
    // print goes to a silenced console, so nothing is shown.
    const error = new Error("outer", { cause: new Error(code) });
    routeLog("planted", { error });
    try {
      expect(await found()).toEqual(["log lines"]);
    } finally {
      logLines.pop();
    }
    const debug = console.debug;
    console.debug = () => undefined;
    const restore = captureOutput();
    const before = logLines.length;
    try {
      console.debug(error);
      expect(await found()).toEqual(["log lines"]);
    } finally {
      restore();
      console.debug = debug;
      logLines.splice(before);
    }

    const rollback = new Error("roll back");
    for (const table of tables) {
      let names: string[] = [];
      await expect(
        direct.begin(async (tx) => {
          await plantRow(tx, table, code);
          names = await found(tx);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
      expect({ table, names }).toEqual({ table, names: [table] });
    }
    expect(await found()).toEqual([]);
  });

  it("no log line, audit row, identity event, operator event or email holds a code", async () => {
    // One code from each route that answers with one, so this means something when it runs alone.
    const { org, owner } = await newOrgWithOwner();
    const operator = await newOperator("platform_security");
    const first = await join(org, owner, "leakone");
    const second = await join(org, owner, "leaktwo");
    const invitation = await invite(org, owner, uniqueEmail("pending"), "staff");
    await resend(org, owner, invitation.invitationId);
    await productReset(org, owner, first.userId);
    await supportReset(operator, second.email);

    const sources = await collectSources();
    for (const name of ["log lines", "emails", "notices"]) {
      expect(sources.get(name)!.length).toBeGreaterThan(2);
    }
    for (const name of [
      "app.audit_events",
      "identity.second_factor_events",
      "identity.operator_events",
    ]) {
      expect(sources.get(name)).toContain("{");
    }

    // The search first proves itself: a planted code is found, however it is written.
    const [real] = [...issued];
    const planted = new Map(sources);
    planted.set("planted", `x ${real!.toLowerCase().replaceAll("-", " ")} y`);
    planted.set("planted bytes", asText({ raw: Buffer.from(real!.replaceAll("-", "")) }));
    expect(sourcesHolding(planted, issued)).toEqual(["planted", "planted bytes"]);

    expect(sourcesHolding(sources, issued)).toEqual([]);
  });
});
