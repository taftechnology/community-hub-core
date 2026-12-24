import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createBroadcast,
  deleteBroadcast,
  UNSUBSCRIBE_PATH,
  type BulkMailMessage,
} from "@community-hub/communications";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createFormsRateLimiter } from "@community-hub/forms";
import { withRequest } from "@community-hub/kernel";
import { createPerson, updatePerson } from "@community-hub/people";
import { createImplicitOrganisation } from "@community-hub/tenancy";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createApiBroadcastSender } from "./broadcast-sender.js";
import type { Checkout } from "./checkout.js";
import { createDeferredTracker } from "./deferred.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { memberRoutes, type MemberRouteDeps } from "./member-routes.js";
import { startServer } from "./server.js";
import { unsubscribeRoutes } from "./unsubscribe-routes.js";

// The unsubscribe page and its one-click request, over the real service and database (spec
// 2026-12-23-broadcast-messages, "Unsubscribe"). Fixture people are synthetic.

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME = path.resolve(HERE, "../../../packages/db/test/.runtime.json");
const PORT = 18793;
const API_HOSTNAME = "api.au.example.test";

const account = ["12", "34", "56", "78", "90", "12"].join("");
const KEY_ARN = `arn:aws:kms:ap-southeast-2:${account}:key/mrk-${"cd".repeat(16)}`;
const secretArn = (name: string) =>
  `arn:aws:secretsmanager:ap-southeast-2:${account}:secret:hub-${name}-ab12cd`;

const LIVE_HEADING = "Unsubscribe from emails";
const DONE_HEADING = "You&#39;re unsubscribed";
const EXPIRED_HEADING = "This link has expired";
const FAILED_HEADING = "Something went wrong";

const actorUserId = newId();
const kms = createLocalKmsPort();

let direct: ReturnType<typeof createPlaintextDirectSql>;
let platform: ReturnType<typeof createPlaintextPlatformSql>;
let identity: ReturnType<typeof createPlaintextIdentitySql>;
let appSql: ReturnType<typeof createPlaintextAppSql>;
let server: Server;
let checkouts = 0;
let down = false;
const logged: unknown[] = [];
const planKey = `unsubscribe_${newId().replaceAll("-", "").slice(-10)}`;

const checkout: Checkout<unknown> = async (role, run) => {
  if (down) {
    throw new Error("synthetic read failure");
  }
  return run(role === "app" ? appSql : role === "identity" ? identity : platform);
};

function env(): ServiceEnv {
  const read = readServiceEnv(
    {
      PORT: String(PORT),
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
      APP_SECRET_ARN: secretArn("app"),
      IDENTITY_SECRET_ARN: secretArn("identity"),
      PLATFORM_SECRET_ARN: secretArn("platform"),
    },
    readFileSync(path.join(HERE, "../certs/rds-ap-southeast-2-bundle.pem"), "utf8"),
  );
  if (!read.ok) {
    throw new Error("synthetic env");
  }
  return read.env;
}

beforeAll(async () => {
  const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
  const url = (role: "app" | "identity" | "platform") =>
    `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(direct);
  await direct`delete from identity.identity_keys`;
  platform = createPlaintextPlatformSql(url("platform"));
  identity = createPlaintextIdentitySql(url("identity"));
  appSql = createPlaintextAppSql(url("app"));
  await upsertPlan(platform, {
    key: planKey,
    entitlements: [
      { key: "communications.email", limit: null },
      { key: "mobile.listing", limit: null },
    ],
  });
  server = startServer({
    env: env(),
    routes: unsubscribeRoutes({
      checkout: (role, run) => {
        checkouts += 1;
        return checkout(role, run);
      },
      apiHostname: API_HOSTNAME,
      now: () => new Date(),
      log: (message, fields) => {
        logged.push({ message, fields });
      },
    }),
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
  if (server) {
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  }
  await Promise.all([platform?.end(), identity?.end(), appSql?.end(), direct?.end()]);
});

beforeEach(async () => {
  down = false;
  logged.length = 0;
  // A claim reaches every community, so nothing left by another test may still be due.
  await direct`
    update app.broadcasts set status = 'stopped' where status in ('scheduled', 'sending')
  `;
});

interface Scope {
  orgId: string;
  communityId: string;
}

async function community(siteTitle: string | null = "Synthetic Parish"): Promise<Scope> {
  const slug = `unsub-${newId().replaceAll("-", "").slice(-12)}`;
  const created = await createImplicitOrganisation(platform, {
    organisationSlug: slug,
    communitySlug: slug,
  });
  const scope = { orgId: created.organisationId, communityId: created.communityId };
  await assignPlan(platform, {
    organisationId: scope.orgId,
    planKey,
    now: new Date(Date.now() - 3_600_000),
  });
  if (siteTitle !== null) {
    await direct`
      insert into app.community_profiles
        (org_id, community_id, site_title, time_zone, version, updated_at, updated_by_user_id)
      values (${scope.orgId}, ${scope.communityId}, ${siteTitle}, 'Australia/Sydney', 1, now(),
        ${actorUserId})
    `;
  }
  return scope;
}

const scoped = <T>(scope: Scope, run: Parameters<typeof withAppTransaction<T>>[2]) =>
  withRequest({ requestId: newId() }, () => withAppTransaction(appSql, scope, run));

let counter = 0;
const address = () => `unsub.${(counter += 1)}.${newId().slice(-8)}@example.test`;

async function contact(scope: Scope, email: string): Promise<string> {
  return scoped(scope, async (tx) => {
    const made = await createPerson(tx, kms, KEY_ARN, {
      now: new Date(),
      declaredAdult: true,
      householdId: null,
      dateOfBirth: null,
      givenName: "Zyxsynthetic",
      familyName: "Recipientname",
      email,
      phone: null,
      actorUserId,
    });
    return made.personId;
  });
}

async function changeAddress(scope: Scope, personId: string, email: string | null): Promise<void> {
  await scoped(scope, async (tx) => {
    const [row] = await tx<{ version: number }[]>`
      select version from app.persons where id = ${personId}::uuid
    `;
    await updatePerson(tx, kms, KEY_ARN, {
      personId,
      version: row!.version,
      actorUserId,
      now: new Date(),
      changes: { email },
    });
  });
}

async function broadcast(scope: Scope): Promise<string> {
  return scoped(scope, async (tx) => {
    const made = await createBroadcast(
      tx,
      { ...scope, userId: actorUserId, kms, keyArn: KEY_ARN, now: new Date(Date.now() - 1_000) },
      { clientKey: newId(), subject: "Synthetic", body: "Synthetic body", scheduledAt: null },
    );
    return made.id;
  });
}

// Sends one new message and answers each address's link token.
async function send(scope: Scope): Promise<Map<string, string>> {
  await broadcast(scope);
  const sent: BulkMailMessage[] = [];
  const sender = createApiBroadcastSender({
    checkout,
    kms,
    keyArn: KEY_ARN,
    mail: {
      async send(message) {
        sent.push(message);
        return "sent";
      },
    },
    now: () => new Date(),
    unsubscribeBaseUrl: `https://${API_HOSTNAME}`,
    mailPerSecond: 50,
    brake: { holds: async () => false, sent: () => undefined },
    items: { read: async () => ({ state: "gone" }) },
    events: { rsvpPersonIds: async () => [], eventExists: async () => false },
  });
  while (await sender.pass()) {
    // Until nothing is due.
  }
  return new Map(
    sent.map((message) => [message.to, new URL(message.unsubscribeUrl).searchParams.get("t")!]),
  );
}

// One community with one contact who has had one message.
async function sentTo(siteTitle: string | null = "Synthetic Parish") {
  const scope = await community(siteTitle);
  const email = address();
  const personId = await contact(scope, email);
  const token = (await send(scope)).get(email)!;
  return { scope, email, personId, token };
}

type Answer = { status: number; text: string; headers: Headers };

async function request(
  method: "GET" | "POST",
  token: string | null,
  options: { body?: RequestInit["body"]; headers?: Record<string, string>; host?: string } = {},
): Promise<Answer> {
  const query = token === null ? "" : `?t=${encodeURIComponent(token)}`;
  const response = await fetch(`http://127.0.0.1:${PORT}${UNSUBSCRIBE_PATH}${query}`, {
    method,
    redirect: "manual",
    headers: { "x-community-hub-hostname": options.host ?? API_HOSTNAME, ...options.headers },
    ...(options.body === undefined ? {} : { body: options.body }),
  });
  return { status: response.status, text: await response.text(), headers: response.headers };
}

const get = (token: string | null) => request("GET", token);
const post = (token: string | null) =>
  request("POST", token, { body: new URLSearchParams(), headers: { origin: "null" } });

async function blocks(scope: Scope) {
  return direct<{ person_id: string; email_bidx: Buffer | null; source: string }[]>`
    select person_id::text as person_id, email_bidx, source from app.email_unsubscribes
    where org_id = ${scope.orgId}::uuid order by created_at
  `;
}

async function bidx(personId: string): Promise<Buffer | null> {
  const [row] = await direct<{ email_bidx: Buffer | null }[]>`
    select email_bidx from app.persons where id = ${personId}::uuid
  `;
  return row!.email_bidx;
}

async function recipients(scope: Scope) {
  return direct`
    select person_id::text, status, attempted_at, token_hash from app.broadcast_recipients
    where org_id = ${scope.orgId}::uuid order by broadcast_id, person_id
  `;
}

function expectPageHeaders(answer: Answer): void {
  expect(answer.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(answer.headers.get("cache-control")).toBe("no-store");
  expect(answer.headers.get("referrer-policy")).toBe("no-referrer");
  expect(answer.headers.get("x-robots-tag")).toBe("noindex");
  expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
  const policy = answer.headers.get("content-security-policy")!;
  const nonce = /style-src 'nonce-([^']+)'/.exec(policy)?.[1];
  expect(policy).toBe(
    `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
  );
  expect(answer.text).toContain(`<style nonce="${nonce}">`);
  expect(answer.text).toContain('<html lang="en">');
  expect(answer.text).toContain('<meta name="viewport" content="width=device-width');
  expect(answer.text).toMatch(/<title>[^<]+<\/title>/);
  expect(answer.text.match(/<h1>/g)).toHaveLength(1);
  expect(answer.text).not.toContain("<script");
}

describe("GET unsubscribe", () => {
  it("names the community, shows one button and writes nothing", async () => {
    const { scope, email, personId, token } = await sentTo("Synthetic Parish");
    const before = await recipients(scope);
    const answer = await get(token);
    expect(answer.status).toBe(200);
    expectPageHeaders(answer);
    expect(answer.text).toContain(`<h1>${LIVE_HEADING}</h1>`);
    expect(answer.text).toContain("Stop getting group emails from Synthetic Parish?");
    expect(answer.text).toContain("Sign-in codes and receipts will still arrive.");
    expect(answer.text).toContain('<form method="post">');
    expect(answer.text.match(/<button type="submit">Unsubscribe<\/button>/g)).toHaveLength(1);
    expect(answer.text).toContain("button:focus-visible{outline:");
    for (const secret of [token, email, "Zyxsynthetic", "Recipientname", personId]) {
      expect(answer.text).not.toContain(secret);
    }
    expect(await blocks(scope)).toEqual([]);
    expect(await recipients(scope)).toEqual(before);
  });

  it("uses the community's own name with no Site Title, and escapes a title", async () => {
    const own = await sentTo(null);
    await direct`
      update platform.communities set name = 'Synthetic School' where id = ${own.scope.communityId}
    `;
    expect((await get(own.token)).text).toContain("from Synthetic School?");

    const marked = await sentTo(`<b>"Synthetic" & Co</b>`);
    const text = (await get(marked.token)).text;
    expect(text).toContain("from &lt;b&gt;&quot;Synthetic&quot; &amp; Co&lt;/b&gt;?");
    expect(text).not.toContain("<b>");
  });
});

describe("POST unsubscribe", () => {
  it("blocks that person in that community only, and the sender then skips them", async () => {
    const scope = await community("Synthetic Parish");
    const other = await community("Other Synthetic Parish");
    const email = address();
    const personId = await contact(scope, email);
    const stays = address();
    await contact(scope, stays);
    await contact(other, email);
    const token = (await send(scope)).get(email)!;

    const answer = await post(token);
    expect(answer.status).toBe(200);
    expectPageHeaders(answer);
    expect(answer.text).toContain(`<h1>${DONE_HEADING}</h1>`);
    expect(answer.text).toContain("Synthetic Parish won&#39;t send you any more group emails.");
    expect(answer.text).toContain("Sign-in codes and receipts will still arrive.");
    for (const secret of [token, email, "Zyxsynthetic", "Recipientname", personId]) {
      expect(answer.text).not.toContain(secret);
    }
    expect(await blocks(scope)).toEqual([
      { person_id: personId, email_bidx: await bidx(personId), source: "link" },
    ]);
    expect(await blocks(other)).toEqual([]);

    expect([...(await send(scope)).keys()]).toEqual([stays]);
    expect([...(await send(other)).keys()]).toEqual([email]);
  });

  it("answers the same the second time and keeps one block", async () => {
    const { scope, token } = await sentTo();
    const first = await post(token);
    const second = await post(token);
    const body = (answer: Answer) => answer.text.replace(/nonce="[^"]+"/g, "");
    expect(second.status).toBe(first.status);
    expect(body(second)).toBe(body(first));
    expect(await blocks(scope)).toHaveLength(1);
  });

  it("takes a mail app's one-click request, urlencoded or multipart, from any origin or none", async () => {
    const form = new FormData();
    form.set("List-Unsubscribe", "One-Click");
    const cases: { body?: RequestInit["body"]; headers?: Record<string, string> }[] = [
      { body: new URLSearchParams({ "List-Unsubscribe": "One-Click" }) },
      { body: form },
      {
        body: new URLSearchParams({ "List-Unsubscribe": "One-Click" }),
        headers: { origin: "https://mail.provider.example.test" },
      },
      { body: "anything at all", headers: { "content-type": "text/plain" } },
      {},
    ];
    for (const one of cases) {
      const { scope, token } = await sentTo();
      const answer = await request("POST", token, one);
      expect(answer.status).toBe(200);
      expect(answer.text).toContain(DONE_HEADING);
      expect(await blocks(scope)).toHaveLength(1);
    }
  });

  it("refuses a body over 4,096 bytes and writes nothing", async () => {
    const { scope, token } = await sentTo();
    const answer = await request("POST", token, { body: "x".repeat(4097) });
    expect(answer.status).toBe(400);
    expect(await blocks(scope)).toEqual([]);
  });

  it("blocks each of two people who used one address at different times", async () => {
    const scope = await community();
    const email = address();
    const elsewhere = () => address();
    // The second person had the address first, then the first person did.
    const second = await contact(scope, email);
    const secondToken = (await send(scope)).get(email)!;
    await changeAddress(scope, second, elsewhere());
    const first = await contact(scope, email);
    const firstToken = (await send(scope)).get(email)!;

    expect((await post(firstToken)).text).toContain(DONE_HEADING);
    await changeAddress(scope, first, elsewhere());
    await changeAddress(scope, second, email);
    expect((await post(secondToken)).text).toContain(DONE_HEADING);
    const rows = await blocks(scope);
    expect(rows.map((row) => row.person_id)).toEqual([first, second]);
    expect(rows[0]!.email_bidx).toEqual(rows[1]!.email_bidx);
    await changeAddress(scope, second, elsewhere());
    expect([...(await send(scope)).keys()]).toEqual([]);
  });

  it("blocks the person and their current address when it changed since the email", async () => {
    const { scope, email, personId, token } = await sentTo();
    const old = await bidx(personId);
    const next = address();
    await changeAddress(scope, personId, next);

    expect((await post(token)).text).toContain(DONE_HEADING);
    const rows = await blocks(scope);
    expect(rows).toEqual([
      { person_id: personId, email_bidx: await bidx(personId), source: "link" },
    ]);
    expect(rows[0]!.email_bidx).not.toEqual(old);
    // The person at another address, and whoever has the blocked one, are left out. Whoever has
    // the old one is not.
    await changeAddress(scope, personId, address());
    await contact(scope, next);
    await contact(scope, email);
    expect([...(await send(scope)).keys()]).toEqual([email]);
  });

  it("blocks by person when the contact has no address now", async () => {
    const { scope, personId, token } = await sentTo();
    await changeAddress(scope, personId, null);

    expect((await post(token)).text).toContain(DONE_HEADING);
    expect(await blocks(scope)).toEqual([
      { person_id: personId, email_bidx: null, source: "link" },
    ]);
    await changeAddress(scope, personId, address());
    expect([...(await send(scope)).keys()]).toEqual([]);
  });

  it("still works for a suspended community, a read-only one and a deleted message", async () => {
    const suspended = await sentTo();
    await direct`
      update platform.communities set suspended_at = now(), suspended_reason = 'other'
      where id = ${suspended.scope.communityId}
    `;
    const readOnly = await sentTo();
    await direct`
      insert into platform.billing_accounts
        (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${readOnly.scope.orgId}, 'self_serve', ${`cus_${readOnly.scope.orgId}`},
        ${`sub_${readOnly.scope.orgId}`}, 'canceled')
    `;
    const deleted = await sentTo();
    const [message] = await direct<{ id: string }[]>`
      select id::text from app.broadcasts where org_id = ${deleted.scope.orgId}::uuid
    `;
    await scoped(deleted.scope, (tx) =>
      deleteBroadcast(
        tx,
        { ...deleted.scope, userId: actorUserId, kms, keyArn: KEY_ARN, now: new Date() },
        { broadcastId: message!.id },
      ),
    );

    for (const { scope, token } of [suspended, readOnly, deleted]) {
      expect((await get(token)).text).toContain(LIVE_HEADING);
      expect((await post(token)).text).toContain(DONE_HEADING);
      expect(await blocks(scope)).toHaveLength(1);
    }
  });
});

describe("a link that no longer works", () => {
  async function expectExpired(answer: Answer): Promise<void> {
    expect(answer.status).toBe(404);
    expectPageHeaders(answer);
    expect(answer.text).toContain(`<h1>${EXPIRED_HEADING}</h1>`);
    expect(answer.text).toContain("To unsubscribe, use the link in a newer email.");
    expect(answer.text).not.toContain("<form");
    expect(answer.text).not.toContain(DONE_HEADING);
  }

  it("shows the expired page for an unknown link and writes nothing", async () => {
    const { scope } = await sentTo();
    const unknown = randomBytes(32).toString("base64url");
    const shown = await get(unknown);
    await expectExpired(shown);
    await expectExpired(await post(unknown));
    expect(await blocks(scope)).toEqual([]);
  });

  it("treats a malformed token as unknown without a database call", async () => {
    const { token } = await sentTo();
    checkouts = 0;
    for (const bad of [null, "", "short", `${token}a`, token.slice(1), `${token.slice(1)}=`]) {
      await expectExpired(await get(bad));
      await expectExpired(await post(bad));
    }
    expect(checkouts).toBe(0);
  });

  it("expires after a year", async () => {
    const { scope, token } = await sentTo();
    await direct`
      update app.broadcast_recipients set attempted_at = now() - interval '1 year 1 day'
      where org_id = ${scope.orgId}::uuid
    `;
    await expectExpired(await get(token));
    await expectExpired(await post(token));
    expect(await blocks(scope)).toEqual([]);
  });

  it("expires when the contact's recipient row is gone", async () => {
    const { scope, token } = await sentTo();
    await direct`delete from app.broadcast_recipients where org_id = ${scope.orgId}::uuid`;
    await expectExpired(await post(token));
    expect(await blocks(scope)).toEqual([]);
  });
});

describe("the service around it", () => {
  it("answers on the API hostname only", async () => {
    const { scope, token } = await sentTo();
    const answer = await request("POST", token, { host: "auth.au.example.test" });
    expect(answer.status).toBe(404);
    expect(answer.text).toBe("");
    expect(await blocks(scope)).toEqual([]);
  });

  it("never says done on a failure, and keeps the token out of every log line", async () => {
    const { token } = await sentTo();
    const lines: string[] = [];
    const spies = (["log", "info", "warn", "error"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      }),
    );
    try {
      await get(token);
      await post(token);
      await post(`${token}x`);
      down = true;
      const failed = await post(token);
      expect(failed.status).toBe(500);
      expectPageHeaders(failed);
      expect(failed.text).toContain(`<h1>${FAILED_HEADING}</h1>`);
      expect(failed.text).toContain(
        "We couldn&#39;t confirm that you&#39;re unsubscribed. Please try again.",
      );
      expect(failed.text).not.toContain(DONE_HEADING);
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
    // The gate's own line and the route's, one of each a request.
    expect(lines.length).toBeGreaterThanOrEqual(4);
    expect(logged).toHaveLength(4);
    const everything = lines.join("\n") + JSON.stringify(logged);
    expect(everything).toContain(UNSUBSCRIBE_PATH);
    expect(everything).not.toContain(token);
  });

  it("still sends a blocked person a sign-in code", async () => {
    const { scope, email, token } = await sentTo();
    await platform`
      insert into platform.billing_accounts
        (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${scope.orgId}, 'self_serve', ${`cus_${scope.orgId}`}, ${`sub_${scope.orgId}`},
        'active')
    `;
    expect((await post(token)).text).toContain(DONE_HEADING);

    const codesTo: string[] = [];
    const deferred = createDeferredTracker();
    const unused = () => Promise.resolve();
    const routes = memberRoutes({
      checkout: checkout as MemberRouteDeps["checkout"],
      kms: () => kms,
      keyArn: KEY_ARN,
      mail: {
        send(message) {
          codesTo.push(message.to);
          return Promise.resolve();
        },
      },
      accountMail: { sendDeleted: unused, sendPasskeyAdded: unused, sendPasskeyReset: unused },
      now: () => new Date(),
      apiHostname: API_HOSTNAME,
      log: () => undefined,
      report: () => undefined,
      guardLog: () => undefined,
      config: { limiterKey: new Uint8Array(32).fill(7) },
      limiter: (sql) =>
        createFormsRateLimiter({
          sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
          now: () => new Date(),
        }),
      deferred,
    });
    const start = routes.find((route) => route.pattern === "/v1/member/auth/start")!;
    const answer = await withRequest({ requestId: newId() }, () =>
      Promise.resolve(
        start.handle(
          new Request("http://127.0.0.1/v1/member/auth/start", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-community-hub-hostname": API_HOSTNAME,
              "x-community-hub-client-ip": "203.0.113.9",
            },
            body: JSON.stringify({ community: scope.communityId, email }),
          }),
          { billing: "exempt", pattern: "/v1/member/auth/start" },
        ),
      ),
    );
    expect(answer.status).toBe(204);
    await deferred.drain(5_000, (ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    expect(codesTo).toEqual([email]);
  });
});
