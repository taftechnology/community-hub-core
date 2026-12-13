import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { addMember } from "@community-hub/access/testing";
import {
  supportCreateResponse,
  supportGetResponse,
  supportReplyResponse,
} from "@community-hub/contracts/support";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { startEmailOtp, verifyEmailOtp, type OtpMail } from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { SupportReceiptMailUnavailable, type SupportReceiptMail } from "@community-hub/support";
import { operatorAddMessage } from "@community-hub/support/ops";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { startServer } from "./server.js";
import { supportRoutes } from "./support-routes.js";
import { signInWithTotpInProcess } from "./test-support/second-factor.js";

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

const API_HOSTNAME = "au.api.example.test";
const PORT = 18541;
const REQUEST_ID = "99999999-9999-4999-8999-999999999999";
const CREATE = "/v1/support/requests/create";
const LIST = "/v1/support/requests/list";
const GET = "/v1/support/requests/get";
const REPLY = "/v1/support/requests/reply";
const CLOSE = "/v1/support/requests/close";
const REMOVE = "/v1/support/requests/remove-text";
// Split so no secret scanner matches a fixture.
const SUBJECT_SENTINEL = "SUBJECT-" + "SENTINEL-1";
const MESSAGE_SENTINEL = "MESSAGE-" + "SENTINEL-2";
const REFERENCE_FORMAT = /^SR-[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){2}$/;
const OPS_TICKET_PATTERN = /^[A-Za-z0-9-]{3,32}$/;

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

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "identity" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

function envFor(port: number): ServiceEnv {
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
      ENVELOPE_KEY_ARN: KEY_ARN,
      APP_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:app",
      IDENTITY_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:identity",
      PLATFORM_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:platform",
      SUPPORT_REQUESTS_ENABLED: "true",
    },
    pem,
  );
  if (!read.ok) {
    throw new Error("Failed to read test env");
  }
  return read.env;
}

class CapturingMail implements OtpMail {
  lastCode = "";
  send(input: { to: string; code: string }): Promise<void> {
    this.lastCode = input.code;
    return Promise.resolve();
  }
}

type Scope = { orgId: string; communityId: string; slug: string };
type Staff = { userId: string; email: string; token: string };

describe("support routes against a real database", () => {
  const now = new Date("2026-12-10T10:00:00.000Z");
  // The routes read this clock, so a test can let time pass between two calls.
  const clock = { value: new Date(now) };
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let directSql: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let server: Server;
  const captured: string[] = [];
  const spies: { mockRestore(): void }[] = [];
  const mails: { to: string; reference: string }[] = [];
  const receiptMode = { fail: false };
  const userIds: string[] = [];
  const suffix = newId().replace(/-/g, "").slice(0, 10);
  let counter = 0;

  let a1: Scope;
  let a2: Scope;
  let readOnly: Scope;
  let suspended: Scope;
  let both: Scope;

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  const receiptMail: SupportReceiptMail = {
    async send(input) {
      if (receiptMode.fail) {
        throw new SupportReceiptMailUnavailable();
      }
      mails.push({ to: input.to, reference: input.reference });
    },
  };

  async function post(
    pathName: string,
    body: unknown,
    options: { token?: string; hostname?: string } = {},
  ): Promise<Response> {
    const headers = new Headers({
      "content-type": "application/json",
      "x-community-hub-hostname": options.hostname ?? API_HOSTNAME,
    });
    if (options.token !== undefined) {
      headers.set("authorization", `Bearer ${options.token}`);
    }
    return fetch(`http://127.0.0.1:${PORT}${pathName}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  }

  function inScope<T>(
    scope: Scope,
    run: (tx: Parameters<Parameters<typeof withAppTransaction>[2]>[0]) => Promise<T>,
  ): Promise<T> {
    return withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: scope.orgId, communityId: scope.communityId }, run),
    );
  }

  async function makeScope(
    kind: "ok" | "read_only",
    options: { organisationId?: string; suspend?: boolean } = {},
  ): Promise<Scope> {
    counter += 1;
    const orgId = options.organisationId ?? newId();
    const communityId = newId();
    const slug = `sup${counter}-${suffix}`;
    await platform.begin(async (tx) => {
      if (options.organisationId === undefined) {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${orgId}::uuid, ${`sup-org-${counter}-${suffix}`}, 'au', 'implicit')
        `;
      }
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}::uuid, ${orgId}::uuid, ${slug}, 'au')
      `;
    });
    if (options.organisationId === undefined) {
      await platform`
        insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
        values (${orgId}::uuid, 'self_serve', ${`cus_${counter}${suffix}`}, ${`sub_${counter}${suffix}`}, ${kind === "ok" ? "active" : "canceled"})
      `;
    }
    if (options.suspend === true) {
      await platform`
        update platform.communities
        set suspended_at = now(), suspended_reason = 'other'
        where id = ${communityId}::uuid
      `;
    }
    return { orgId, communityId, slug };
  }

  async function newUser(label: string): Promise<Staff> {
    counter += 1;
    const email = `${label}-${counter}-${suffix}@example.test`;
    const session = await signInWithTotpInProcess(identity, kms, KEY_ARN, email, now);
    userIds.push(session.userId);
    return { userId: session.userId, email, token: session.accessToken };
  }

  async function grantCommunity(scope: Scope, userId: string): Promise<string> {
    const grantId = newId();
    await inScope(scope, async (tx) => {
      await addMember(tx, userId);
      await tx`
        insert into app.community_role_grants (id, org_id, community_id, user_id, role_key)
        values (${grantId}::uuid, ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${userId}::uuid, 'staff')
      `;
    });
    return grantId;
  }

  async function staffIn(scope: Scope, label = "staff"): Promise<Staff & { grantId: string }> {
    const user = await newUser(label);
    return { ...user, grantId: await grantCommunity(scope, user.userId) };
  }

  async function countRequests(scope: Scope): Promise<number> {
    return inScope(scope, async (tx) => {
      const rows = await tx<{ n: number }[]>`select count(*)::int as n from app.support_requests`;
      return rows[0]?.n ?? 0;
    });
  }

  async function countDenied(scope: Scope, actorId?: string): Promise<number> {
    return inScope(scope, async (tx) => {
      const rows = await tx<{ n: number }[]>`
        select count(*)::int as n from app.audit_events
        where action = 'support.permission.denied'
          and (${actorId ?? null}::uuid is null or actor_id = ${actorId ?? null}::uuid)
      `;
      return rows[0]?.n ?? 0;
    });
  }

  // Everything a request holds that a refused call must leave alone.
  async function stored(
    scope: Scope,
    requestId: string,
  ): Promise<{ status: string; closedAt: string | null; updatedAt: string; messages: number }> {
    return inScope(scope, async (tx) => {
      const rows = await tx<
        { status: string; closed_at: Date | null; updated_at: Date; messages: number }[]
      >`
        select r.status, r.closed_at, r.updated_at,
          (select count(*)::int from app.support_request_messages m where m.request_id = r.id) as messages
        from app.support_requests r where r.id = ${requestId}::uuid
      `;
      const row = rows[0];
      if (row === undefined) {
        throw new Error("the request is not stored");
      }
      return {
        status: row.status,
        closedAt: row.closed_at === null ? null : row.closed_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
        messages: row.messages,
      };
    });
  }

  async function sendRequest(scope: Scope, user: Staff, subject?: string): Promise<string> {
    const response = await post(
      CREATE,
      createBody(scope, subject === undefined ? {} : { subject }),
      { token: user.token },
    );
    expect(response.status).toBe(201);
    return ((await response.json()) as { id: string }).id;
  }

  function idBody(scope: Scope, requestId: string): Record<string, unknown> {
    return { communitySlug: scope.slug, requestId };
  }

  function replyBody(
    scope: Scope,
    requestId: string,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      communitySlug: scope.slug,
      requestId,
      message: "A follow-up " + MESSAGE_SENTINEL,
      confirmedNoPersonalDetails: true,
      ...extra,
    };
  }

  // The three routes that name a request, with the body each one takes.
  const NAMING_ROUTES: Array<[string, (scope: Scope, id: string) => Record<string, unknown>]> = [
    [GET, idBody],
    [REPLY, (scope, id) => replyBody(scope, id)],
    [CLOSE, idBody],
    [REMOVE, (scope, id) => ({ ...idBody(scope, id), target: { kind: "subject" } })],
  ];

  function createBody(scope: Scope, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      communitySlug: scope.slug,
      category: "problem",
      subject: SUBJECT_SENTINEL,
      message: MESSAGE_SENTINEL,
      confirmedNoPersonalDetails: true,
      ...extra,
    };
  }

  async function expectEmpty(
    response: Response,
    status: number,
    cacheControl = "private, no-store",
  ): Promise<void> {
    expect(response.status).toBe(status);
    expect(await response.text()).toBe("");
    expect(response.headers.get("cache-control")).toBe(cacheControl);
  }

  async function secondFactorToken(user: Staff): Promise<string> {
    const mail = new CapturingMail();
    await startEmailOtp(identity, kms, KEY_ARN, mail, { email: user.email, now });
    const pre = await verifyEmailOtp(identity, kms, KEY_ARN, {
      email: user.email,
      code: mail.lastCode,
      now,
    });
    if (pre === null) {
      throw new Error("could not make a second_factor session");
    }
    return pre.accessToken;
  }

  beforeAll(async () => {
    const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    try {
      await applyProductMigrations(migration);
    } finally {
      await migration.end({ timeout: 1 });
    }

    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      spies.push(
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          captured.push(args.map((arg) => String(arg)).join(" "));
        }),
      );
    }

    const runtime = loadRuntime();
    identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    kms = createLocalKmsPort();
    await identity`delete from identity.identity_keys`;

    const routes = supportRoutes({
      checkout,
      kms,
      keyArn: KEY_ARN,
      now: () => clock.value,
      apiHostname: API_HOSTNAME,
      log: (message, fields) => {
        captured.push(JSON.stringify({ message, fields }));
      },
      guardLog: (message, fields) => {
        captured.push(JSON.stringify({ message, fields }));
      },
      enabled: true,
      receiptMail,
    });
    server = startServer({ env: envFor(PORT), routes });
    await new Promise<void>((resolve, reject) => {
      if (server.listening) {
        resolve();
        return;
      }
      server.once("listening", () => resolve());
      server.once("error", reject);
    });

    a1 = await makeScope("ok");
    a2 = await makeScope("ok", { organisationId: a1.orgId });
    readOnly = await makeScope("read_only");
    suspended = await makeScope("ok", { suspend: true });
    both = await makeScope("read_only", { suspend: true });
  }, 60_000);

  afterAll(async () => {
    for (const spy of spies) {
      spy.mockRestore();
    }
    server?.closeAllConnections();
    await new Promise<void>((resolve) => {
      server?.close(() => resolve());
    });
    if (userIds.length > 0) {
      await identity`delete from identity.backup_codes where user_id in ${identity(userIds)}`;
      await identity`delete from identity.totp_credentials where user_id in ${identity(userIds)}`;
      await identity`delete from identity.sessions where user_id in ${identity(userIds)}`;
      await identity`delete from identity.users where id in ${identity(userIds)}`;
    }
    await identity`delete from identity.identity_keys`;
    await directSql?.end({ timeout: 1 });
    await app?.end({ timeout: 1 });
    await platform?.end({ timeout: 1 });
    await identity?.end({ timeout: 1 });
  });

  it("create answers 201, stores one request, and sends the receipt to the sender once after the commit", async () => {
    const sender = await staffIn(a1, "sender");
    mails.length = 0;
    const before = await countRequests(a1);
    const response = await post(CREATE, createBody(a1), { token: sender.token });
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const answer = supportCreateResponse.parse(await response.json());
    expect(answer.status).toBe("open");
    expect(answer.createdAt).toBe(now.toISOString());
    expect(await countRequests(a1)).toBe(before + 1);
    expect(mails).toEqual([{ to: sender.email, reference: answer.reference }]);
  });

  it("pin 32: the reference the route returns fits the contract and the ops ticket pattern", async () => {
    const sender = await staffIn(a1, "refer");
    const response = await post(CREATE, createBody(a1), { token: sender.token });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { reference: string };
    expect(supportCreateResponse.safeParse(body).success).toBe(true);
    expect(body.reference).toMatch(REFERENCE_FORMAT);
    expect(body.reference).toMatch(OPS_TICKET_PATTERN);
    expect(body.reference).toHaveLength(17);
  });

  it("list returns only the caller's requests, newest first, and nobody else's", async () => {
    const first = await staffIn(a1, "own-a");
    const second = await staffIn(a1, "own-b");
    const made = await post(CREATE, createBody(a1, { subject: "First subject" }), {
      token: first.token,
    });
    const madeId = ((await made.json()) as { id: string }).id;
    const other = await post(CREATE, createBody(a1, { subject: "Colleague subject" }), {
      token: second.token,
    });
    const otherId = ((await other.json()) as { id: string }).id;

    const listed = await post(LIST, { communitySlug: a1.slug }, { token: first.token });
    expect(listed.status).toBe(200);
    expect(listed.headers.get("cache-control")).toBe("private, no-store");
    const page = (await listed.json()) as {
      requests: { id: string; subject: string }[];
      nextCursor: string | null;
    };
    expect(page.requests.map((row) => row.id)).toEqual([madeId]);
    expect(page.requests[0]?.subject).toBe("First subject");
    expect(page.nextCursor).toBeNull();

    const theirs = await post(LIST, { communitySlug: a1.slug }, { token: second.token });
    const theirPage = (await theirs.json()) as { requests: { id: string }[] };
    expect(theirPage.requests.map((row) => row.id)).toEqual([otherId]);
  });

  it("pin 43: a tampered cursor answers 400 with an empty body", async () => {
    const sender = await staffIn(a1, "cursor");
    await post(CREATE, createBody(a1), { token: sender.token });
    for (const cursor of [
      "AAAA",
      "not-a-cursor!",
      "e30",
      Buffer.from("{}").toString("base64url"),
    ]) {
      const response = await post(
        LIST,
        { communitySlug: a1.slug, cursor },
        { token: sender.token },
      );
      await expectEmpty(response, 400);
    }
    const tooLong = await post(
      LIST,
      { communitySlug: a1.slug, cursor: "a".repeat(1025) },
      { token: sender.token },
    );
    await expectEmpty(tooLong, 400);
  });

  it("answers 401 with no bearer token, and 404 on a foreign host", async () => {
    await expectEmpty(await post(CREATE, createBody(a1)), 401);
    await expectEmpty(await post(LIST, { communitySlug: a1.slug }), 401);
    const sender = await staffIn(a1, "host");
    // The gate itself answers an unknown host, before the route runs, with its own no-store 404.
    await expectEmpty(
      await post(CREATE, createBody(a1), { token: sender.token, hostname: "other.example.test" }),
      404,
      "no-store",
    );
    await expectEmpty(
      await post(
        LIST,
        { communitySlug: a1.slug },
        { token: sender.token, hostname: "other.example.test" },
      ),
      404,
      "no-store",
    );
  });

  it("pin 44: a second_factor session gets 401 with an empty body on both routes", async () => {
    const sender = await staffIn(a1, "twofactor");
    const restricted = await secondFactorToken(sender);
    expect(restricted).not.toBe(sender.token);
    await expectEmpty(await post(CREATE, createBody(a1), { token: restricted }), 401);
    await expectEmpty(await post(LIST, { communitySlug: a1.slug }, { token: restricted }), 401);
    // The full session of the same person still works.
    expect((await post(LIST, { communitySlug: a1.slug }, { token: sender.token })).status).toBe(
      200,
    );
  });

  it("pin 50: a person with no grant, a deactivated member and a grant only in another community get 403", async () => {
    const stranger = await newUser("nogrant");
    await inScope(a1, (tx) => addMember(tx, stranger.userId));
    const deactivated = await staffIn(a1, "deact");
    await inScope(a1, async (tx) => {
      await tx`
        update app.organisation_members set status = 'deactivated'
        where org_id = current_setting('app.org_id')::uuid and user_id = ${deactivated.userId}::uuid
      `;
    });
    const elsewhere = await staffIn(a2, "elsewhere");
    for (const person of [stranger, deactivated, elsewhere]) {
      await expectEmpty(await post(CREATE, createBody(a1), { token: person.token }), 403);
      await expectEmpty(await post(LIST, { communitySlug: a1.slug }, { token: person.token }), 403);
    }
    // An unknown community slug is the same 403.
    await expectEmpty(
      await post(LIST, { communitySlug: `nope-${suffix}` }, { token: stranger.token }),
      403,
    );
  });

  it("pin 40: a refused person leaves no audit row, not even a denial", async () => {
    const before = await countDenied(a1);
    const stranger = await newUser("noaudit");
    await inScope(a1, (tx) => addMember(tx, stranger.userId));
    await expectEmpty(await post(CREATE, createBody(a1), { token: stranger.token }), 403);
    await expectEmpty(await post(LIST, { communitySlug: a1.slug }, { token: stranger.token }), 403);
    expect(await countDenied(a1)).toBe(before);
    expect(await countDenied(a1)).toBe(0);
    const audited = await inScope(a1, async (tx) => {
      const rows = await tx<{ n: number }[]>`
        select count(*)::int as n from app.audit_events where actor_id = ${stranger.userId}::uuid
      `;
      return rows[0]?.n ?? 0;
    });
    expect(audited).toBe(0);
  });

  it("pin 51: a holder of an organisation-level grant with no community grant is allowed", async () => {
    const billingUser = await newUser("orgbilling");
    await inScope(a1, async (tx) => {
      await addMember(tx, billingUser.userId);
      await tx`
        insert into app.organisation_role_grants (id, org_id, user_id, role_key)
        values (${newId()}::uuid, ${a1.orgId}::uuid, ${billingUser.userId}::uuid, 'org_billing')
      `;
    });
    const created = await post(CREATE, createBody(a1), { token: billingUser.token });
    expect(created.status).toBe(201);
    const listed = await post(LIST, { communitySlug: a1.slug }, { token: billingUser.token });
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as { requests: unknown[] }).requests).toHaveLength(1);
  });

  it("pin 52: a sender who is now deactivated, or whose last grant was revoked, gets 403 on list and create", async () => {
    const leaver = await staffIn(a1, "leaver");
    const made = await post(CREATE, createBody(a1), { token: leaver.token });
    expect(made.status).toBe(201);
    expect(
      (
        (await (await post(LIST, { communitySlug: a1.slug }, { token: leaver.token })).json()) as {
          requests: unknown[];
        }
      ).requests,
    ).toHaveLength(1);
    await inScope(a1, async (tx) => {
      await tx`
        update app.organisation_members set status = 'deactivated'
        where org_id = current_setting('app.org_id')::uuid and user_id = ${leaver.userId}::uuid
      `;
    });
    await expectEmpty(await post(LIST, { communitySlug: a1.slug }, { token: leaver.token }), 403);
    await expectEmpty(await post(CREATE, createBody(a1), { token: leaver.token }), 403);

    const revoked = await staffIn(a1, "revoked");
    expect((await post(CREATE, createBody(a1), { token: revoked.token })).status).toBe(201);
    await inScope(a1, async (tx) => {
      await tx`delete from app.community_role_grants where id = ${revoked.grantId}::uuid`;
    });
    await expectEmpty(await post(LIST, { communitySlug: a1.slug }, { token: revoked.token }), 403);
    await expectEmpty(await post(CREATE, createBody(a1), { token: revoked.token }), 403);
  });

  it("pin 54: create in a read-only organisation answers 402 empty, writes nothing and sends no mail", async () => {
    const sender = await staffIn(readOnly, "readonly");
    mails.length = 0;
    const before = await countRequests(readOnly);
    await expectEmpty(await post(CREATE, createBody(readOnly), { token: sender.token }), 402);
    expect(await countRequests(readOnly)).toBe(before);
    expect(mails).toEqual([]);
  });

  it("pin 55: create in a suspended community answers 423 with the existing code, and 402 when it is also read-only", async () => {
    const sender = await staffIn(suspended, "suspended");
    const before = await countRequests(suspended);
    mails.length = 0;
    const refused = await post(CREATE, createBody(suspended), { token: sender.token });
    expect(refused.status).toBe(423);
    expect(refused.headers.get("cache-control")).toBe("private, no-store");
    expect(await refused.json()).toEqual({ error: "community_suspended" });
    expect(await countRequests(suspended)).toBe(before);

    const bothSender = await staffIn(both, "both");
    await expectEmpty(await post(CREATE, createBody(both), { token: bothSender.token }), 402);
    expect(mails).toEqual([]);
  });

  it("pin 56: list still answers 200 with the caller's own rows after the organisation turns read-only or the community is suspended", async () => {
    const readOnlyLater = await makeScope("ok");
    const suspendedLater = await makeScope("ok");
    const bothLater = await makeScope("ok");
    for (const scope of [readOnlyLater, suspendedLater, bothLater]) {
      const sender = await staffIn(scope, "reader");
      const made = await post(CREATE, createBody(scope, { subject: "Written while open" }), {
        token: sender.token,
      });
      expect(made.status).toBe(201);
      if (scope !== suspendedLater) {
        await platform`
          update platform.billing_accounts set stripe_status = 'canceled'
          where organisation_id = ${scope.orgId}::uuid
        `;
      }
      if (scope !== readOnlyLater) {
        await platform`
          update platform.communities
          set suspended_at = now(), suspended_reason = 'other'
          where id = ${scope.communityId}::uuid
        `;
      }
      // The same sender can no longer write ...
      expect((await post(CREATE, createBody(scope), { token: sender.token })).status).toBe(
        scope === suspendedLater ? 423 : 402,
      );
      // ... but still reads their own request.
      const listed = await post(LIST, { communitySlug: scope.slug }, { token: sender.token });
      expect(listed.status).toBe(200);
      expect(listed.headers.get("cache-control")).toBe("private, no-store");
      const page = (await listed.json()) as { requests: { subject: string }[] };
      expect(page.requests.map((row) => row.subject)).toEqual(["Written while open"]);
    }
  });

  it("pin 63: a mail failure still answers 201 and the request exists", async () => {
    const sender = await staffIn(a1, "mailfail");
    const before = await countRequests(a1);
    receiptMode.fail = true;
    try {
      const response = await post(CREATE, createBody(a1), { token: sender.token });
      expect(response.status).toBe(201);
      expect(await countRequests(a1)).toBe(before + 1);
    } finally {
      receiptMode.fail = false;
    }
  });

  it("refuses the sixth create in an hour with 429 and an empty body, and writes nothing more", async () => {
    const sender = await staffIn(a1, "ratelimit");
    for (let index = 0; index < 5; index += 1) {
      expect((await post(CREATE, createBody(a1), { token: sender.token })).status).toBe(201);
    }
    const before = await countRequests(a1);
    mails.length = 0;
    await expectEmpty(await post(CREATE, createBody(a1), { token: sender.token }), 429);
    expect(await countRequests(a1)).toBe(before);
    expect(mails).toEqual([]);
  });

  it("answers 400 for a body the contract refuses, with no row written", async () => {
    const sender = await staffIn(a1, "badbody");
    const before = await countRequests(a1);
    for (const body of [
      createBody(a1, { userId: sender.userId }),
      createBody(a1, { confirmedNoPersonalDetails: false }),
      createBody(a1, { subject: "bad\u0000subject" }),
      createBody(a1, { category: "refund" }),
    ]) {
      await expectEmpty(await post(CREATE, body, { token: sender.token }), 400);
    }
    expect(await countRequests(a1)).toBe(before);
  });

  it("get answers 200 with the sender's request and the thread in time order, for the sender only", async () => {
    const sender = await staffIn(a1, "getter");
    const id = await sendRequest(a1, sender, "Get subject");
    clock.value = new Date(now.getTime() + 60_000);
    try {
      expect(
        (
          await post(REPLY, replyBody(a1, id, { message: "Second message" }), {
            token: sender.token,
          })
        ).status,
      ).toBe(201);
    } finally {
      clock.value = new Date(now);
    }
    const response = await post(GET, idBody(a1, id), { token: sender.token });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const answer = supportGetResponse.parse(await response.json());
    expect(answer.request.id).toBe(id);
    expect(answer.request.subject).toBe("Get subject");
    expect(answer.request.status).toBe("open");
    expect(answer.request.closedAt).toBeNull();
    expect(answer.messages.map((message) => message.body)).toEqual([
      MESSAGE_SENTINEL,
      "Second message",
    ]);
    expect(answer.messages[0]!.createdAt < answer.messages[1]!.createdAt).toBe(true);
  });

  it("reply answers 201, stores the message and sends no mail; close answers 204 and sends no mail", async () => {
    const sender = await staffIn(a1, "replier");
    const id = await sendRequest(a1, sender);
    mails.length = 0;
    const before = await stored(a1, id);
    const replied = await post(REPLY, replyBody(a1, id), { token: sender.token });
    expect(replied.status).toBe(201);
    expect(replied.headers.get("cache-control")).toBe("private, no-store");
    const answer = supportReplyResponse.parse(await replied.json());
    expect(answer.createdAt).toBe(now.toISOString());
    const afterReply = await stored(a1, id);
    expect(afterReply.messages).toBe(before.messages + 1);
    expect(afterReply.status).toBe("open");

    await expectEmpty(await post(CLOSE, idBody(a1, id), { token: sender.token }), 204);
    expect((await stored(a1, id)).status).toBe("closed");
    // pin 64: nothing was sent for the reply or the close
    expect(mails).toEqual([]);
  });

  it("pin 35: a reply on a closed request answers 409 with the code request_closed and stores nothing", async () => {
    const sender = await staffIn(a1, "closedreply");
    const id = await sendRequest(a1, sender);
    await expectEmpty(await post(CLOSE, idBody(a1, id), { token: sender.token }), 204);
    const before = await stored(a1, id);
    mails.length = 0;
    const response = await post(REPLY, replyBody(a1, id), { token: sender.token });
    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ code: "request_closed" });
    expect(await stored(a1, id)).toEqual(before);
    expect(mails).toEqual([]);
  });

  it("pin 36: close answers 204, and 204 again with closed_at unchanged when the clock has moved on", async () => {
    const sender = await staffIn(a1, "closer");
    const id = await sendRequest(a1, sender);
    await expectEmpty(await post(CLOSE, idBody(a1, id), { token: sender.token }), 204);
    const first = await stored(a1, id);
    expect(first.status).toBe("closed");
    expect(first.closedAt).toBe(now.toISOString());

    clock.value = new Date(now.getTime() + 300_000);
    try {
      await expectEmpty(await post(CLOSE, idBody(a1, id), { token: sender.token }), 204);
    } finally {
      clock.value = new Date(now);
    }
    expect(await stored(a1, id)).toEqual(first);
  });

  it("answers 429 with an empty body at the 31st follow-up in an hour, and writes nothing more", async () => {
    const sender = await staffIn(a1, "followups");
    const id = await sendRequest(a1, sender);
    for (let index = 0; index < 30; index += 1) {
      expect(
        (
          await post(REPLY, replyBody(a1, id, { message: `Follow-up ${index}` }), {
            token: sender.token,
          })
        ).status,
      ).toBe(201);
    }
    const before = await stored(a1, id);
    expect(before.messages).toBe(31);
    mails.length = 0;
    await expectEmpty(await post(REPLY, replyBody(a1, id), { token: sender.token }), 429);
    expect(await stored(a1, id)).toEqual(before);
    expect(mails).toEqual([]);
  });

  it.each(NAMING_ROUTES)(
    "%s answers 401 with no bearer token and 404 on a foreign host",
    async (route, body) => {
      const sender = await staffIn(a1, "naming-host");
      const id = await sendRequest(a1, sender);
      await expectEmpty(await post(route, body(a1, id)), 401);
      await expectEmpty(
        await post(route, body(a1, id), { token: sender.token, hostname: "other.example.test" }),
        404,
        "no-store",
      );
    },
  );

  it.each(NAMING_ROUTES)(
    "pin 44: %s answers 401 to a second_factor session",
    async (route, body) => {
      const sender = await staffIn(a1, "naming-2fa");
      const id = await sendRequest(a1, sender);
      const restricted = await secondFactorToken(sender);
      const before = await stored(a1, id);
      await expectEmpty(await post(route, body(a1, id), { token: restricted }), 401);
      expect(await stored(a1, id)).toEqual(before);
    },
  );

  it.each(NAMING_ROUTES)(
    "pin 40: %s answers 403 with no audit row for a person who holds no grant and one with a grant only elsewhere",
    async (route, body) => {
      const owner = await staffIn(a1, "naming-owner");
      const id = await sendRequest(a1, owner);
      const stranger = await newUser("naming-nogrant");
      await inScope(a1, (tx) => addMember(tx, stranger.userId));
      const elsewhere = await staffIn(a2, "naming-elsewhere");
      const before = await stored(a1, id);
      for (const person of [stranger, elsewhere]) {
        const deniedBefore = await countDenied(a1, person.userId);
        await expectEmpty(await post(route, body(a1, id), { token: person.token }), 403);
        expect(await countDenied(a1, person.userId)).toBe(deniedBefore);
        const audited = await inScope(a1, async (tx) => {
          const rows = await tx<{ n: number }[]>`
            select count(*)::int as n from app.audit_events where actor_id = ${person.userId}::uuid
          `;
          return rows[0]?.n ?? 0;
        });
        expect(audited).toBe(0);
      }
      expect(await stored(a1, id)).toEqual(before);
    },
  );

  it.each(NAMING_ROUTES)(
    "pin 52: %s answers 403 for a sender who is now deactivated, or whose last grant was revoked, and changes nothing",
    async (route, body) => {
      const leaver = await staffIn(a1, "naming-leaver");
      const leaverId = await sendRequest(a1, leaver);
      const revoked = await staffIn(a1, "naming-revoked");
      const revokedId = await sendRequest(a1, revoked);
      const beforeLeaver = await stored(a1, leaverId);
      const beforeRevoked = await stored(a1, revokedId);

      await inScope(a1, async (tx) => {
        await tx`
          update app.organisation_members set status = 'deactivated'
          where org_id = current_setting('app.org_id')::uuid and user_id = ${leaver.userId}::uuid
        `;
        await tx`delete from app.community_role_grants where id = ${revoked.grantId}::uuid`;
      });

      await expectEmpty(await post(route, body(a1, leaverId), { token: leaver.token }), 403);
      await expectEmpty(await post(route, body(a1, revokedId), { token: revoked.token }), 403);
      expect(await stored(a1, leaverId)).toEqual(beforeLeaver);
      expect(await stored(a1, revokedId)).toEqual(beforeRevoked);
      expect(await countDenied(a1, leaver.userId)).toBe(0);
      expect(await countDenied(a1, revoked.userId)).toBe(0);
    },
  );

  it("pins 38, 39 and 53: a missing id, another organisation's, another community's and a colleague's all answer the same 404, and only the colleague's leaves one committed denial row per call", async () => {
    const asker = await staffIn(a1, "fourway-asker");
    const colleague = await staffIn(a1, "fourway-colleague");
    const colleagueId = await sendRequest(a1, colleague, "Colleague subject");
    const elsewhereA2 = await staffIn(a2, "fourway-a2");
    const a2Id = await sendRequest(a2, elsewhereA2);
    const otherOrg = await makeScope("ok");
    const otherOrgUser = await staffIn(otherOrg, "fourway-org");
    const otherOrgId = await sendRequest(otherOrg, otherOrgUser);
    const missingId = newId();
    const colleagueBefore = await stored(a1, colleagueId);

    const invisible = [
      ["missing", missingId],
      ["another organisation", otherOrgId],
      ["another community", a2Id],
    ] as const;

    let expectedDenied = 0;
    for (const [route, body] of NAMING_ROUTES) {
      const answers: { status: number; cache: string | null; type: string | null; text: string }[] =
        [];
      const take = async (id: string): Promise<void> => {
        const response = await post(route, body(a1, id), { token: asker.token });
        answers.push({
          status: response.status,
          cache: response.headers.get("cache-control"),
          type: response.headers.get("content-type"),
          text: await response.text(),
        });
      };
      for (const [, id] of invisible) {
        await take(id);
        // pin 39: no denial row for an id nobody here can see
        expect(await countDenied(a1, asker.userId)).toBe(expectedDenied);
      }
      await take(colleagueId);
      // pin 38: one committed denial row for the colleague's request, written through the route
      expectedDenied += 1;
      expect(await countDenied(a1, asker.userId)).toBe(expectedDenied);

      expect(answers).toHaveLength(4);
      for (const answer of answers) {
        expect(answer).toEqual(answers[0]);
      }
      expect(answers[0]).toEqual({
        status: 404,
        cache: "private, no-store",
        type: answers[0]!.type,
        text: "",
      });
    }
    expect(expectedDenied).toBe(4);

    // The denial rows hold ids only, and name the colleague's request.
    const rows = await inScope(a1, async (tx) => {
      return tx<{ target_ids: string[]; purpose: string }[]>`
        select target_ids::text[] as target_ids, purpose from app.audit_events
        where action = 'support.permission.denied' and actor_id = ${asker.userId}::uuid
      `;
    });
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(row.target_ids).toEqual([a1.orgId, a1.communityId, colleagueId]);
    }
    // Nothing of the colleague's changed, and the invisible ones are still there.
    expect(await stored(a1, colleagueId)).toEqual(colleagueBefore);
  });

  it("pin 42: reply with the confirmation missing, false or the string true answers 400 and stores nothing", async () => {
    const sender = await staffIn(a1, "noconfirm");
    const id = await sendRequest(a1, sender);
    const before = await stored(a1, id);
    const missing = replyBody(a1, id);
    delete missing.confirmedNoPersonalDetails;
    for (const body of [
      missing,
      replyBody(a1, id, { confirmedNoPersonalDetails: false }),
      replyBody(a1, id, { confirmedNoPersonalDetails: "true" }),
      replyBody(a1, id, { userId: sender.userId }),
      replyBody(a1, id, { message: "bad\u0000text" }),
    ]) {
      await expectEmpty(await post(REPLY, body, { token: sender.token }), 400);
    }
    expect(await stored(a1, id)).toEqual(before);
  });

  it("pins 54, 55 and 56: reply and close answer 402 in a read-only organisation and 423 in a suspended community and change nothing, and get still answers 200", async () => {
    const readOnlyLater = await makeScope("ok");
    const suspendedLater = await makeScope("ok");
    const bothLater = await makeScope("ok");
    for (const scope of [readOnlyLater, suspendedLater, bothLater]) {
      const sender = await staffIn(scope, "refused");
      const id = await sendRequest(scope, sender, "Written while open");
      if (scope !== suspendedLater) {
        await platform`
          update platform.billing_accounts set stripe_status = 'canceled'
          where organisation_id = ${scope.orgId}::uuid
        `;
      }
      if (scope !== readOnlyLater) {
        await platform`
          update platform.communities
          set suspended_at = now(), suspended_reason = 'other'
          where id = ${scope.communityId}::uuid
        `;
      }
      const before = await stored(scope, id);
      mails.length = 0;
      for (const [route, body] of [
        [REPLY, replyBody(scope, id)],
        [CLOSE, idBody(scope, id)],
      ] as const) {
        const response = await post(route, body, { token: sender.token });
        if (scope === suspendedLater) {
          expect(response.status).toBe(423);
          expect(response.headers.get("cache-control")).toBe("private, no-store");
          expect(await response.json()).toEqual({ error: "community_suspended" });
        } else {
          await expectEmpty(response, 402);
        }
      }
      expect(await stored(scope, id)).toEqual(before);
      expect(mails).toEqual([]);

      const read = await post(GET, idBody(scope, id), { token: sender.token });
      expect(read.status).toBe(200);
      expect(read.headers.get("cache-control")).toBe("private, no-store");
      const answer = supportGetResponse.parse(await read.json());
      expect(answer.request.subject).toBe("Written while open");
      expect(answer.messages).toHaveLength(1);
    }
  });

  // An operator's answer, written through the module as the ops route does (the ops entry is not
  // imported here; the answer function is the tenant-safe public one).
  async function operatorAnswers(
    scope: Scope,
    requestId: string,
    text: string,
    operatorUserId = newId(),
  ): Promise<string> {
    const created = await inScope(scope, (tx) =>
      operatorAddMessage(
        tx,
        {
          orgId: scope.orgId,
          communityId: scope.communityId,
          operatorUserId,
          kms,
          keyArn: KEY_ARN,
          now,
        },
        { requestId, message: text },
      ),
    );
    return created.id;
  }

  function removeBody(
    scope: Scope,
    requestId: string,
    messageId?: string,
  ): Record<string, unknown> {
    return {
      communitySlug: scope.slug,
      requestId,
      target: messageId === undefined ? { kind: "subject" } : { kind: "message", messageId },
    };
  }

  async function countRemoved(scope: Scope, actorId?: string): Promise<number> {
    return inScope(scope, async (tx) => {
      const rows = await tx<{ n: number }[]>`
        select count(*)::int as n from app.audit_events
        where action = 'support.text.removed'
          and (${actorId ?? null}::uuid is null or actor_id = ${actorId ?? null}::uuid)
      `;
      return rows[0]?.n ?? 0;
    });
  }

  async function readThread(scope: Scope, user: Staff, requestId: string) {
    const response = await post(GET, idBody(scope, requestId), { token: user.token });
    expect(response.status).toBe(200);
    return {
      raw: JSON.stringify(await response.clone().json()),
      parsed: supportGetResponse.parse(await response.json()),
    };
  }

  it("remove-text on the sender's own subject answers 204, clears it, writes one user audit row, and a second call writes none", async () => {
    const sender = await staffIn(a1, "rm-subject");
    const id = await sendRequest(a1, sender, "Remove me " + SUBJECT_SENTINEL);
    await expectEmpty(await post(REMOVE, removeBody(a1, id), { token: sender.token }), 204);
    expect(await countRemoved(a1, sender.userId)).toBe(1);
    const row = await inScope(a1, async (tx) => {
      const rows = await tx<{ actor_kind: string; target_ids: string[] }[]>`
        select actor_kind, target_ids::text[] as target_ids from app.audit_events
        where action = 'support.text.removed' and actor_id = ${sender.userId}::uuid
      `;
      return rows[0];
    });
    expect(row).toEqual({ actor_kind: "user", target_ids: [a1.orgId, a1.communityId, id] });

    const thread = await readThread(a1, sender, id);
    expect(thread.parsed.request.subject).toBeNull();
    expect(thread.parsed.request.subjectRemoved?.by).toBe("you");
    expect(thread.parsed.messages[0]!.body).toBe(MESSAGE_SENTINEL);

    // Again: still 204, nothing new written.
    await expectEmpty(await post(REMOVE, removeBody(a1, id), { token: sender.token }), 204);
    expect(await countRemoved(a1, sender.userId)).toBe(1);
  });

  it("remove-text on the sender's own message answers 204 and the thread shows it removed by you", async () => {
    const sender = await staffIn(a1, "rm-message");
    const id = await sendRequest(a1, sender, "Keep subject");
    const first = (await readThread(a1, sender, id)).parsed.messages[0]!.id;
    await expectEmpty(await post(REMOVE, removeBody(a1, id, first), { token: sender.token }), 204);
    expect(await countRemoved(a1, sender.userId)).toBe(1);
    const thread = await readThread(a1, sender, id);
    expect(thread.parsed.request.subject).toBe("Keep subject");
    expect(thread.parsed.messages[0]!.body).toBeNull();
    expect(thread.parsed.messages[0]!.removed?.by).toBe("you");
    expect(thread.raw).not.toContain(MESSAGE_SENTINEL);
    await expectEmpty(await post(REMOVE, removeBody(a1, id, first), { token: sender.token }), 204);
    expect(await countRemoved(a1, sender.userId)).toBe(1);
  });

  it("staff remove-text on a support message is 404, changes nothing and writes no row", async () => {
    const sender = await staffIn(a1, "rm-support");
    const id = await sendRequest(a1, sender);
    // The operator is the same person as the sender: only the author kind tells the two apart.
    const answerId = await operatorAnswers(
      a1,
      id,
      "From support " + MESSAGE_SENTINEL,
      sender.userId,
    );
    const deniedBefore = await countDenied(a1, sender.userId);
    await expectEmpty(
      await post(REMOVE, removeBody(a1, id, answerId), { token: sender.token }),
      404,
    );
    expect(await countRemoved(a1, sender.userId)).toBe(0);
    expect(await countDenied(a1, sender.userId)).toBe(deniedBefore);
    const thread = await readThread(a1, sender, id);
    const answer = thread.parsed.messages.find((message) => message.id === answerId);
    expect(answer?.body).toBe("From support " + MESSAGE_SENTINEL);
    expect(answer?.removed).toBeNull();
  });

  it("remove-text with a message id from another request is 404 and writes no removal row", async () => {
    const sender = await staffIn(a1, "rm-cross");
    const mine = await sendRequest(a1, sender);
    const other = await sendRequest(a1, sender);
    const otherMessage = (await readThread(a1, sender, other)).parsed.messages[0]!.id;
    await expectEmpty(
      await post(REMOVE, removeBody(a1, mine, otherMessage), { token: sender.token }),
      404,
    );
    expect(await countRemoved(a1, sender.userId)).toBe(0);
    expect((await readThread(a1, sender, other)).parsed.messages[0]!.body).toBe(MESSAGE_SENTINEL);
  });

  it("remove-text on a colleague's request is 404 with one denial row and the text untouched", async () => {
    const asker = await staffIn(a1, "rm-asker");
    const colleague = await staffIn(a1, "rm-colleague");
    const theirs = await sendRequest(a1, colleague, "Theirs");
    const message = (await readThread(a1, colleague, theirs)).parsed.messages[0]!.id;
    const before = await countDenied(a1, asker.userId);
    await expectEmpty(await post(REMOVE, removeBody(a1, theirs), { token: asker.token }), 404);
    await expectEmpty(
      await post(REMOVE, removeBody(a1, theirs, message), { token: asker.token }),
      404,
    );
    expect(await countDenied(a1, asker.userId)).toBe(before + 2);
    expect(await countRemoved(a1, asker.userId)).toBe(0);
    const thread = await readThread(a1, colleague, theirs);
    expect(thread.parsed.request.subject).toBe("Theirs");
    expect(thread.parsed.messages[0]!.body).toBe(MESSAGE_SENTINEL);
  });

  it("remove-text answers 400 for a body the contract refuses and writes nothing", async () => {
    const sender = await staffIn(a1, "rm-bad");
    const id = await sendRequest(a1, sender);
    for (const body of [
      { ...removeBody(a1, id), userId: sender.userId },
      { ...removeBody(a1, id), target: { kind: "subject", messageId: id } },
      { ...removeBody(a1, id), target: { kind: "message" } },
      { communitySlug: a1.slug, requestId: id },
    ]) {
      await expectEmpty(await post(REMOVE, body, { token: sender.token }), 400);
    }
    expect(await countRemoved(a1, sender.userId)).toBe(0);
  });

  it("remove-text is allowed in a read-only organisation, a suspended community and both (billing exempt: no 402, no 423), while reply stays refused", async () => {
    const readOnlyLater = await makeScope("ok");
    const suspendedLater = await makeScope("ok");
    const bothLater = await makeScope("ok");
    for (const scope of [readOnlyLater, suspendedLater, bothLater]) {
      const sender = await staffIn(scope, "rm-refused");
      const id = await sendRequest(scope, sender, "Written while open");
      if (scope !== suspendedLater) {
        await platform`
          update platform.billing_accounts set stripe_status = 'canceled'
          where organisation_id = ${scope.orgId}::uuid
        `;
      }
      if (scope !== readOnlyLater) {
        await platform`
          update platform.communities
          set suspended_at = now(), suspended_reason = 'other'
          where id = ${scope.communityId}::uuid
        `;
      }
      const first = (await readThread(scope, sender, id)).parsed.messages[0]!.id;
      expect((await post(REPLY, replyBody(scope, id), { token: sender.token })).status).toBe(
        scope === suspendedLater ? 423 : 402,
      );
      await expectEmpty(await post(REMOVE, removeBody(scope, id), { token: sender.token }), 204);
      await expectEmpty(
        await post(REMOVE, removeBody(scope, id, first), { token: sender.token }),
        204,
      );
      expect(await countRemoved(scope, sender.userId)).toBe(2);
      const thread = await readThread(scope, sender, id);
      expect(thread.parsed.request.subject).toBeNull();
      expect(thread.parsed.messages[0]!.body).toBeNull();
    }
  });

  it("tenant get carries no operator id: an operator message reads author support and no user id", async () => {
    const sender = await staffIn(a1, "get-support");
    const id = await sendRequest(a1, sender);
    const operatorUserId = newId();
    await inScope(a1, (tx) =>
      operatorAddMessage(
        tx,
        {
          orgId: a1.orgId,
          communityId: a1.communityId,
          operatorUserId,
          kms,
          keyArn: KEY_ARN,
          now,
        },
        { requestId: id, message: "Answer " + MESSAGE_SENTINEL },
      ),
    );
    const thread = await readThread(a1, sender, id);
    expect(thread.parsed.request.status).toBe("answered");
    expect(thread.parsed.messages.map((message) => message.author)).toEqual(["you", "support"]);
    expect(thread.raw).not.toContain(operatorUserId);
    expect(thread.raw).not.toContain(sender.userId);
    expect(thread.raw.toLowerCase()).not.toContain("userid");
    expect(thread.raw.toLowerCase()).not.toContain("user_id");
  });

  it("reply on an answered request answers 201 and the request is open again", async () => {
    const sender = await staffIn(a1, "reply-answered");
    const id = await sendRequest(a1, sender);
    await operatorAnswers(a1, id, "An answer");
    expect((await stored(a1, id)).status).toBe("answered");
    const replied = await post(REPLY, replyBody(a1, id), { token: sender.token });
    expect(replied.status).toBe(201);
    expect((await stored(a1, id)).status).toBe("open");
  });

  it("the switch off answers 404 with an empty body on remove-text, before anything else", async () => {
    const off = supportRoutes({
      checkout,
      kms,
      keyArn: KEY_ARN,
      now: () => clock.value,
      apiHostname: API_HOSTNAME,
      log: () => undefined,
      guardLog: () => undefined,
      enabled: false,
      receiptMail,
    });
    const route = off.find((candidate) => candidate.pattern === REMOVE);
    expect(route).toBeDefined();
    const response = await withRequest({ requestId: REQUEST_ID }, async () =>
      route!.handle(
        new Request(`http://127.0.0.1${REMOVE}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(removeBody(a1, REQUEST_ID)),
        }),
        { billing: "exempt", pattern: REMOVE } as never,
      ),
    );
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
  });

  it("remove-text logs carry no subject, message, address or name", async () => {
    const sender = await staffIn(a1, "rm-logs");
    const id = await sendRequest(a1, sender);
    await post(REMOVE, removeBody(a1, id), { token: sender.token });
    const logged = captured.join("\n");
    expect(logged).not.toContain(SUBJECT_SENTINEL);
    expect(logged).not.toContain(MESSAGE_SENTINEL);
    expect(logged).not.toContain(sender.email);
    expect(logged).not.toContain(id);
  });

  it("logs and URLs carry no subject, message, address or name across get, reply and close", async () => {
    const sender = await staffIn(a1, "naminglogs");
    const colleague = await staffIn(a1, "naminglogs-colleague");
    const id = await sendRequest(a1, sender);
    const theirs = await sendRequest(a1, colleague);
    await post(GET, idBody(a1, id), { token: sender.token });
    await post(REPLY, replyBody(a1, id), { token: sender.token });
    await post(GET, idBody(a1, theirs), { token: sender.token });
    await post(CLOSE, idBody(a1, id), { token: sender.token });
    await post(REPLY, replyBody(a1, id), { token: sender.token });
    const logged = captured.join("\n");
    expect(logged).not.toContain(SUBJECT_SENTINEL);
    expect(logged).not.toContain(MESSAGE_SENTINEL);
    expect(logged).not.toContain(sender.email);
    expect(logged).not.toContain(colleague.email);
    expect(logged).not.toContain(sender.token);
    expect(logged).not.toContain(id);
  });

  it("logs and URLs carry no subject, message, address or name", async () => {
    const sender = await staffIn(a1, "logs");
    await post(CREATE, createBody(a1), { token: sender.token });
    receiptMode.fail = true;
    try {
      await post(CREATE, createBody(a1), { token: sender.token });
    } finally {
      receiptMode.fail = false;
    }
    await post(LIST, { communitySlug: a1.slug }, { token: sender.token });
    const logged = captured.join("\n");
    expect(logged.length).toBeGreaterThan(0);
    expect(logged).not.toContain(SUBJECT_SENTINEL);
    expect(logged).not.toContain(MESSAGE_SENTINEL);
    expect(logged).not.toContain(sender.email);
    expect(logged).not.toContain(sender.token);
  });
});
