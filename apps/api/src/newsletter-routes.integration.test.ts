import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { bootstrapOwner } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import {
  countAudience,
  newsletterConsent,
  readContactNewsletter,
  type NewsletterMailMessage,
} from "@community-hub/communications";
import {
  contactNewsletterResponse,
  newsletterSignUpResponse,
} from "@community-hub/contracts/newsletter";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createFormsRateLimiter, createOriginsRepository } from "@community-hub/forms";
import { withRequest } from "@community-hub/kernel";
import { createHousehold, createPerson } from "@community-hub/people";
import { createImplicitOrganisation } from "@community-hub/tenancy";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createDeferredTracker } from "./deferred.js";
import { PUBLIC_NEWSLETTER_SIGN_UP } from "./gate.js";
import { newsletterRoutes, NEWSLETTER_CONTACT_STATUS } from "./newsletter-routes.js";
import { startServer } from "./server.js";
import {
  API_HOSTNAME,
  arn,
  envFor,
  ORIGIN,
  OTHER_ORIGIN,
} from "./test-support/forms-public-harness.js";
import { signInWithTotpInProcess } from "./test-support/second-factor.js";

// The newsletter over the real service and database (spec 2026-12-23-announcement-email, "The
// newsletter"). Every person is synthetic.

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};
type Scope = { orgId: string; communityId: string };
type Answer = { status: number; text: string; headers: Headers };

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);
const PORT = 18794;
const BASE = `http://127.0.0.1:${PORT}`;
const CONFIRM = "/v1/public/newsletter/confirm";
const GIVEN = "Quillonwick";
const FAMILY = "Sentinelson";
const kms = createLocalKmsPort();
const operator = newId();

let direct: ReturnType<typeof createPlaintextDirectSql>;
let platform: ReturnType<typeof createPlaintextPlatformSql>;
let identity: ReturnType<typeof createPlaintextIdentitySql>;
let appSql: ReturnType<typeof createPlaintextAppSql>;
let server: Server;

const mails: NewsletterMailMessage[] = [];
const logged: unknown[] = [];
const userIds: string[] = [];
const state = {
  enabled: true,
  held: false,
  sends: 0,
  offsetMs: 0,
  turnstile: "passed" as "passed" | "failed" | "unavailable",
  beforeContactCreate: undefined as ((id: string) => Promise<void>) | undefined,
};
const now = () => new Date(Date.now() + state.offsetMs);
const deferred = createDeferredTracker();
const settle = () =>
  deferred.drain(10_000, (ms) => new Promise((resolve) => setTimeout(resolve, ms)));

beforeAll(async () => {
  const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
  const url = (role: "app" | "identity" | "platform") =>
    `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(direct);
  platform = createPlaintextPlatformSql(url("platform"));
  identity = createPlaintextIdentitySql(url("identity"));
  appSql = createPlaintextAppSql(url("app"));
  // An earlier file's sign-in key is wrapped by its own local KMS.
  await identity`delete from identity.identity_keys`;
  const checkout = async <T>(role: string, run: (sql: never) => Promise<T>): Promise<T> =>
    run((role === "app" ? appSql : role === "identity" ? identity : platform) as never);
  server = startServer({
    env: envFor(PORT),
    deferred,
    routes: newsletterRoutes({
      checkout,
      kms: () => kms,
      keyArn: arn(),
      now,
      apiHostname: API_HOSTNAME,
      config: { turnstileSecret: "synthetic-secret-value", limiterKey: new Uint8Array(32).fill(9) },
      verifyTurnstile: () => Promise.resolve(state.turnstile),
      enabled: () => state.enabled,
      brake: {
        holds: async () => state.held,
        sent: () => {
          state.sends += 1;
        },
      },
      mail: {
        async send(message) {
          mails.push(message);
        },
      },
      deferred,
      limiter: (sql) =>
        createFormsRateLimiter({
          sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
          now,
        }),
      log: (message, fields) => {
        logged.push({ message, fields });
      },
      guardLog: (message, fields) => {
        logged.push({ message, fields });
      },
      beforeContactCreate: async (id) => state.beforeContactCreate?.(id),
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
  for (const uid of userIds) {
    await identity`delete from identity.backup_codes where user_id = ${uid}::uuid`;
    await identity`delete from identity.totp_credentials where user_id = ${uid}::uuid`;
    await identity`delete from identity.sessions where user_id = ${uid}::uuid`;
    await identity`delete from identity.users where id = ${uid}::uuid`;
  }
  await identity`delete from identity.identity_keys`;
  await Promise.all([platform?.end(), identity?.end(), appSql?.end(), direct?.end()]);
});

beforeEach(async () => {
  await settle();
  mails.length = 0;
  state.enabled = true;
  state.held = false;
  state.sends = 0;
  state.offsetMs = 0;
  state.turnstile = "passed";
  state.beforeContactCreate = undefined;
});

const inScope = <T>(scope: Scope, run: Parameters<typeof withAppTransaction<T>>[2]) =>
  withRequest({ requestId: newId() }, () => withAppTransaction(appSql, scope, run));

const ALL = ["communications.email", "people.directory"];

async function givePlan(orgId: string, entitlements: readonly string[]): Promise<void> {
  const planKey = `news_${newId().replaceAll("-", "").slice(-14)}`;
  await upsertPlan(platform, {
    key: planKey,
    entitlements: entitlements.map((key) => ({ key: key as never, limit: null })),
  });
  await assignPlan(platform, {
    organisationId: orgId,
    planKey,
    now: new Date(Date.now() - 3_600_000),
  });
}

async function community(
  options: { entitlements?: readonly string[]; billing?: string } = {},
): Promise<Scope & { slug: string }> {
  const slug = `news-${newId().replaceAll("-", "").slice(-12)}`;
  const made = await createImplicitOrganisation(platform, {
    organisationSlug: slug,
    communitySlug: slug,
  });
  const scope = { orgId: made.organisationId, communityId: made.communityId };
  await givePlan(scope.orgId, options.entitlements ?? ALL);
  if (options.billing !== undefined) {
    const tag = scope.orgId.replaceAll("-", "");
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${scope.orgId}::uuid, 'self_serve', ${`cus_${tag}`}, ${`sub_${tag}`}, ${options.billing})
    `;
  }
  await createOriginsRepository({ sql: appSql as never }).save(scope, [ORIGIN], new Date());
  await direct`
    insert into app.community_profiles
      (org_id, community_id, site_title, time_zone, version, updated_at, updated_by_user_id)
    values (${scope.orgId}, ${scope.communityId}, 'Synthetic Parish', 'Australia/Sydney', 1, now(),
      ${operator})
  `;
  return { ...scope, slug };
}

async function suspend(scope: Scope): Promise<void> {
  await platform`
    update platform.communities set suspended_at = now(), suspended_reason = 'other'
    where id = ${scope.communityId}::uuid
  `;
}

let counter = 0;
const address = () => `news.${(counter += 1)}.${newId().slice(-8)}@example.test`;

async function post(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Answer> {
  counter += 1;
  const sent: Record<string, string> = {
    "content-type": "application/json",
    "x-community-hub-hostname": API_HOSTNAME,
    "x-community-hub-client-ip": `10.9.${Math.floor(counter / 250)}.${counter % 250}`,
    origin: ORIGIN,
    ...headers,
  };
  // An empty origin sends none: a staff route refuses a parish website's.
  if (sent.origin === "") {
    delete sent.origin;
  }
  const response = await fetch(`${BASE}${url}`, {
    method: "POST",
    headers: sent,
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text(), headers: response.headers };
}

const body = (scope: Scope, over: Record<string, unknown> = {}) => ({
  community: scope.communityId,
  first_name: GIVEN,
  last_name: FAMILY,
  email: address(),
  under_18: false,
  turnstile_token: "synthetic-turnstile-token",
  ...over,
});

async function signUp(
  scope: Scope,
  over: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<Answer> {
  const answer = await post(PUBLIC_NEWSLETTER_SIGN_UP, body(scope, over), headers);
  await settle();
  return answer;
}

/** What a caller can see of an answer. */
const seen = (answer: Answer) => ({
  status: answer.status,
  body: answer.text,
  headers: [...answer.headers.entries()]
    .filter(([name]) => !["date", "x-request-id"].includes(name))
    .sort(),
});

const tokenOf = (mail: NewsletterMailMessage) =>
  new URL(/https:\S+/.exec(mail.text)![0]).searchParams.get("t")!;

async function invited(scope: Scope, email = address(), over: Record<string, unknown> = {}) {
  const before = mails.length;
  expect((await signUp(scope, { email, ...over })).status).toBe(200);
  expect(mails.length).toBe(before + 1);
  return { email, token: tokenOf(mails.at(-1)!) };
}

async function page(method: "GET" | "POST", token: string): Promise<Answer> {
  const response = await fetch(`${BASE}${CONFIRM}?t=${encodeURIComponent(token)}`, {
    method,
    headers: {
      "x-community-hub-hostname": API_HOSTNAME,
      ...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}),
    },
  });
  return { status: response.status, text: await response.text(), headers: response.headers };
}

async function signUpRows(scope: Scope) {
  return direct<
    {
      confirmed_at: Date | null;
      person_id: string | null;
      sealed: boolean;
      email: Uint8Array | null;
      wording_version: number;
      token_hash: Uint8Array;
      id: string;
    }[]
  >`
    select id::text as id, confirmed_at, person_id::text as person_id,
      email is not null or given_name is not null or family_name is not null as sealed,
      email, wording_version, token_hash
    from app.newsletter_sign_ups
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    order by created_at, id
  `;
}

async function persons(scope: Scope) {
  return direct<
    { id: string; source: string; status: string; is_minor: boolean; given_name: string }[]
  >`
    select id::text as id, source, status, is_minor, given_name
    from app.persons
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    order by id
  `;
}

async function blocks(scope: Scope) {
  return direct<{ person_id: string; lifted: boolean }[]>`
    select person_id::text as person_id, lifted_at is not null as lifted
    from app.email_unsubscribes
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    order by created_at, person_id
  `;
}

// The newsletter lines of a community's contacts.
async function signUpLines(scope: Scope) {
  return direct<{ person_id: string; actor_user_id: string | null; detail: unknown }[]>`
    select person_id::text as person_id, actor_user_id::text as actor_user_id, detail
    from app.person_activity
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and kind = 'newsletter_signed_up'
    order by occurred_at, id
  `;
}

async function audits(scope: Scope) {
  return direct<{ action: string; actor_id: string | null; target_ids: string[] }[]>`
    select action, actor_id::text as actor_id, target_ids::text[] as target_ids
    from app.audit_events
    where org_id = ${scope.orgId}::uuid and action like 'communications.newsletter.%'
    order by seq
  `;
}

async function contact(scope: Scope, email: string): Promise<string> {
  return inScope(scope, async (tx) => {
    const made = await createPerson(tx, kms, arn(), {
      now: new Date(),
      declaredAdult: true,
      householdId: null,
      dateOfBirth: null,
      givenName: "Existing",
      familyName: "Contact",
      email,
      phone: null,
      actorUserId: operator,
    });
    return made.personId;
  });
}

// An unsubscribe of this contact, with the address they have now.
async function unsubscribe(scope: Scope, personId: string): Promise<void> {
  await direct`
    insert into app.email_unsubscribes
      (org_id, community_id, email_bidx, person_id, created_at, source)
    select org_id, community_id, email_bidx, id, now(), 'link' from app.persons
    where org_id = ${scope.orgId}::uuid and id = ${personId}::uuid
  `;
}

const hide = (personId: string) =>
  direct`
    update app.persons set deleted_at = now(), deleted_by = ${operator}::uuid
    where id = ${personId}::uuid
  `;

async function child(scope: Scope, email: string): Promise<string> {
  return inScope(scope, async (tx) => {
    const household = await createHousehold(tx, kms, arn(), {
      now: new Date(),
      label: "Family",
      actorUserId: operator,
    });
    const made = await createPerson(tx, kms, arn(), {
      now: new Date(),
      declaredAdult: false,
      householdId: household.householdId,
      dateOfBirth: `${new Date().getUTCFullYear() - 8}-01-01`,
      givenName: "Childsentinel",
      familyName: "Childfamily",
      email,
      phone: null,
      actorUserId: operator,
    });
    return made.personId;
  });
}

// A contact who unsubscribed at one address and now has another. A second contact made for the
// new address lends its index, which only the service can compute.
async function movedAway(scope: Scope, from: string, to: string): Promise<string> {
  const personId = await contact(scope, from);
  await unsubscribe(scope, personId);
  const lender = await contact(scope, to);
  const [lent] = await direct<{ email_bidx: Uint8Array }[]>`
    select email_bidx from app.persons where id = ${lender}::uuid
  `;
  // Freed from the lender first: one adult per address.
  await direct`
    update app.persons set email_bidx = sha256(convert_to(${lender}, 'utf8'))
    where id = ${lender}::uuid
  `;
  await hide(lender);
  await direct`
    update app.persons set email_bidx = ${lent!.email_bidx} where id = ${personId}::uuid
  `;
  return personId;
}

async function confirm(scope: Scope, email: string): Promise<void> {
  const { token } = await invited(scope, email);
  expect((await page("POST", token)).status).toBe(200);
}

const unsubscribed = (scope: Scope, personId: string) =>
  inScope(scope, async (tx) => (await readContactNewsletter(tx, scope, personId))!.unsubscribed);

const audience = (scope: Scope) => inScope(scope, (tx) => countAudience(tx, scope));

describe("sign-up", { timeout: 180_000 }, () => {
  it("stores a sealed row and emails one link, with none of the typed names", async () => {
    const scope = await community();
    const email = address();
    const answer = await signUp(scope, { email });

    expect(answer.status).toBe(200);
    expect(newsletterSignUpResponse.parse(JSON.parse(answer.text))).toEqual({ ok: true });
    expect(answer.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(mails).toHaveLength(1);
    expect(state.sends).toBe(1);
    const mail = mails[0]!;
    expect(mail.to).toBe(email);
    expect(mail.fromName).toBe("Synthetic Parish");
    expect(mail.text).toContain(newsletterConsent("Synthetic Parish"));
    expect(mail.text).toContain("7 days");
    expect(mail.text).toContain("ignore this email");
    expect(mail.text).toContain(`https://${API_HOSTNAME}${CONFIRM}?t=`);
    expect(`${mail.subject}\n${mail.text}`).not.toContain(GIVEN);
    expect(`${mail.subject}\n${mail.text}`).not.toContain(FAMILY);

    const [row] = await signUpRows(scope);
    expect(row).toMatchObject({ confirmed_at: null, person_id: null, wording_version: 1 });
    expect(Buffer.from(row!.email!).toString("utf8")).not.toContain(email);
    const token = tokenOf(mail);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(row!.token_hash)).toEqual(createHash("sha256").update(token).digest());
    // Nothing else happens until the person confirms.
    expect(await persons(scope)).toEqual([]);
  });

  it("answers the same for a new, known, unsubscribed, hidden, child's and limited address", async () => {
    const scope = await community();
    const known = address();
    await contact(scope, known);
    const gone = address();
    await unsubscribe(scope, await contact(scope, gone));
    const hidden = address();
    await hide(await contact(scope, hidden));
    const childs = address();
    await child(scope, childs);
    const fresh = address();

    const answers: Answer[] = [];
    for (const email of [fresh, known, gone, hidden, childs, fresh]) {
      answers.push(await signUp(scope, { email }));
    }
    for (const answer of answers) {
      expect(seen(answer)).toEqual(seen(answers[0]!));
    }
    // The sixth was the fresh address again within the hour: nothing was sent for it.
    expect(mails.map((mail) => mail.to)).toEqual([fresh, known, gone, hidden, childs]);
    // And nothing was lifted by signing up.
    expect((await blocks(scope)).map((block) => block.lifted)).toEqual([false]);
  });

  it("refuses as the event RSVP route does", async () => {
    const scope = await community();
    expect(JSON.parse((await signUp(scope, { email: "not-an-address" })).text)).toEqual({
      error: "invalid",
      fields: ["email"],
    });
    expect(JSON.parse((await signUp(scope, { first_name: " " })).text)).toEqual({
      error: "invalid",
      fields: ["first_name"],
    });
    expect((await signUp(scope, {}, { "content-type": "text/plain" })).status).toBe(415);
    expect((await signUp(scope, {}, { "x-community-hub-hostname": "other.test" })).status).toBe(
      404,
    );
    expect((await signUp(scope, {}, { origin: OTHER_ORIGIN })).status).toBe(404);
    expect((await signUp({ ...scope, communityId: newId() })).status).toBe(404);
    state.turnstile = "failed";
    expect((await signUp(scope)).status).toBe(403);
    state.turnstile = "unavailable";
    expect((await signUp(scope)).status).toBe(503);
    state.turnstile = "passed";
    const ip = { "x-community-hub-client-ip": "10.200.0.1" };
    const statuses: number[] = [];
    for (let n = 0; n < 11; n += 1) {
      statuses.push((await signUp(scope, {}, ip)).status);
    }
    expect(statuses).toEqual([...Array<number>(10).fill(200), 429]);
  });

  it("answers 503 to every address when the community can't send, sending is off or the brake holds", async () => {
    const suspended = await community();
    await suspend(suspended);
    const readOnly = await community({ billing: "canceled" });
    const noEmail = await community({ entitlements: ["people.directory"] });
    const noDirectory = await community({ entitlements: ["communications.email"] });
    const fine = await community();
    const known = address();
    await contact(fine, known);

    const answers: Answer[] = [];
    for (const scope of [suspended, readOnly, noEmail, noDirectory]) {
      answers.push(await signUp(scope));
      expect(await signUpRows(scope)).toEqual([]);
    }
    state.enabled = false;
    answers.push(await signUp(fine), await signUp(fine, { email: known }));
    state.enabled = true;
    state.held = true;
    answers.push(await signUp(fine), await signUp(fine, { email: known }));
    for (const answer of answers) {
      expect(seen(answer)).toEqual(seen(answers[0]!));
    }
    expect(answers[0]!.status).toBe(503);
    expect(JSON.parse(answers[0]!.text)).toEqual({ error: "unavailable" });
    expect(await signUpRows(fine)).toEqual([]);
    expect(mails).toEqual([]);
  });

  it("stores and sends nothing for someone under 18", async () => {
    const scope = await community();
    const answer = await signUp(scope, { under_18: true });

    expect(answer.status).toBe(422);
    expect(JSON.parse(answer.text)).toEqual({ error: "adults_only" });
    expect(await signUpRows(scope)).toEqual([]);
    expect(mails).toEqual([]);
  });

  it("sends an address one confirmation an hour and three a day", async () => {
    const scope = await community();
    const email = address();
    const counts: number[] = [];
    for (const minutes of [0, 30, 61, 90, 122, 183, 1441]) {
      state.offsetMs = minutes * 60_000;
      expect((await signUp(scope, { email })).status).toBe(200);
      counts.push(mails.length);
    }
    expect(counts).toEqual([1, 1, 2, 2, 3, 3, 4]);
  });

  it("takes 200 sign-ups a day for a community, however they race", async () => {
    const scope = await community();
    const { email } = await invited(scope);
    await direct`
      insert into app.newsletter_sign_ups
        (org_id, community_id, id, email, given_name, family_name, email_bidx, token_hash,
         wording_version, created_at)
      select org_id, community_id, gen_random_uuid(), email, given_name, family_name, email_bidx,
        sha256(convert_to(gen_random_uuid()::text, 'utf8')), 1, created_at
      from app.newsletter_sign_ups, generate_series(1, 198)
      where community_id = ${scope.communityId}::uuid
    `;
    mails.length = 0;

    const racing = await Promise.all(Array.from({ length: 6 }, () => signUp(scope)));
    await settle();
    expect(racing.map((answer) => answer.status).sort()).toEqual([200, 503, 503, 503, 503, 503]);
    expect(await signUpRows(scope)).toHaveLength(200);
    expect(mails).toHaveLength(1);
    // Everyone gets the same, a limited address too.
    expect((await signUp(scope, { email })).status).toBe(503);
  });

  it("sends one email when sign-ups for one address race", async () => {
    const scope = await community();
    const email = address();
    const answers = await Promise.all(Array.from({ length: 6 }, () => signUp(scope, { email })));
    await settle();

    expect(answers.map((answer) => answer.status)).toEqual(Array<number>(6).fill(200));
    expect(mails).toHaveLength(1);
    expect(await signUpRows(scope)).toHaveLength(1);
  });
});

describe("confirming", { timeout: 180_000 }, () => {
  it("writes nothing when the link is only opened", async () => {
    const scope = await community();
    const { token } = await invited(scope);
    const before = await signUpRows(scope);
    const answer = await page("GET", token);

    expect(answer.status).toBe(200);
    expect(answer.text).toContain(newsletterConsent("Synthetic Parish").replaceAll("'", "&#39;"));
    expect(answer.text).toContain('<form method="post">');
    expect(answer.text).toContain("width=device-width");
    expect(answer.text).not.toContain("<script");
    expect(answer.text).not.toContain(token);
    expect(answer.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(answer.headers.get("referrer-policy")).toBe("no-referrer");
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(await signUpRows(scope)).toEqual(before);
    expect(await persons(scope)).toEqual([]);
    expect(await audits(scope)).toEqual([]);
  });

  it("makes the contact and the consent record, once; a used link lifts nothing later", async () => {
    const scope = await community();
    const { token } = await invited(scope);
    const done = await page("POST", token);

    expect(done.status).toBe(200);
    expect(done.text).toContain("confirmed");
    const [made] = await persons(scope);
    expect(made).toMatchObject({ source: "newsletter", status: "active", is_minor: false });
    const [row] = await signUpRows(scope);
    expect(row).toMatchObject({ person_id: made!.id, sealed: false, wording_version: 1 });
    expect(row!.confirmed_at).not.toBeNull();
    const trail = await audits(scope);
    expect(trail.map((entry) => entry.action)).toEqual(["communications.newsletter.confirmed"]);
    expect(trail[0]!.actor_id).toBeNull();
    expect(trail[0]!.target_ids).toContain(made!.id);

    await unsubscribe(scope, made!.id);
    for (const method of ["GET", "POST"] as const) {
      const again = await page(method, token);
      expect(again.text).toContain("Already confirmed");
      expect(again.text).not.toContain("<form");
    }
    expect((await blocks(scope)).map((block) => block.lifted)).toEqual([false]);
    expect(await persons(scope)).toHaveLength(1);
    expect(await audits(scope)).toHaveLength(1);
  });

  it("writes one activity line when confirmed, for a new and for a matched contact, and none for opening or a second time", async () => {
    const scope = await community();
    const { token } = await invited(scope);
    await page("GET", token);
    expect(await signUpLines(scope)).toEqual([]);
    await page("POST", token);
    await page("POST", token);
    const [made] = await persons(scope);
    const [first] = await signUpRows(scope);
    expect(await signUpLines(scope)).toEqual([
      { person_id: made!.id, actor_user_id: null, detail: { signUpId: first!.id } },
    ]);
    // The new contact's "created" line comes first.
    const lines = await direct<{ kind: string }[]>`
      select kind from app.person_activity
      where person_id = ${made!.id}::uuid order by occurred_at, id
    `;
    expect(lines.map((line) => line.kind)).toEqual(["created", "newsletter_signed_up"]);

    const email = address();
    const known = await contact(scope, email);
    await confirm(scope, email);
    const second = (await signUpRows(scope)).find((row) => row.person_id === known);
    expect((await signUpLines(scope))[1]).toEqual({
      person_id: known,
      actor_user_id: null,
      detail: { signUpId: second!.id },
    });
    expect(await signUpLines(scope)).toHaveLength(2);
  });

  it("lifts an unsubscribe only once confirmed, and the address is emailed again", async () => {
    const scope = await community();
    const email = address();
    const personId = await contact(scope, email);
    await unsubscribe(scope, personId);
    const { token } = await invited(scope, email);

    await page("GET", token);
    expect((await blocks(scope)).map((block) => block.lifted)).toEqual([false]);
    expect(await audience(scope)).toEqual({ recipients: 0, unsubscribed: 1 });

    expect((await page("POST", token)).status).toBe(200);
    expect((await blocks(scope)).map((block) => block.lifted)).toEqual([true]);
    expect(await audience(scope)).toEqual({ recipients: 1, unsubscribed: 0 });
    expect((await audits(scope)).map((entry) => entry.action)).toEqual([
      "communications.newsletter.confirmed",
      "communications.newsletter.unsubscribe_lifted",
    ]);
  });

  it("keeps another contact blocked who has moved from the confirmed address", async () => {
    const scope = await community();
    const old = address();
    const moved = address();
    const first = await movedAway(scope, old, moved);
    const second = await contact(scope, old);
    await unsubscribe(scope, second);
    await confirm(scope, old);

    expect((await signUpRows(scope))[0]!.person_id).toBe(second);
    expect(await unsubscribed(scope, first)).toBe(true);
    expect(await unsubscribed(scope, second)).toBe(false);
    expect(await audience(scope)).toEqual({ recipients: 1, unsubscribed: 1 });
  });

  it("blocks the other contact again when their row for the person alone was lifted", async () => {
    const scope = await community();
    const old = address();
    const first = await movedAway(scope, old, address());
    await direct`
      insert into app.email_unsubscribes
        (org_id, community_id, email_bidx, person_id, created_at, lifted_at, source)
      values (${scope.orgId}, ${scope.communityId}, null, ${first}, now() - interval '1 day', now(),
        'link')
    `;
    const second = await contact(scope, old);
    await confirm(scope, old);

    expect(await unsubscribed(scope, first)).toBe(true);
    expect(await unsubscribed(scope, second)).toBe(false);
    expect(await audience(scope)).toEqual({ recipients: 1, unsubscribed: 1 });
  });

  it("frees the other contact once they confirm their own address", async () => {
    const scope = await community();
    const old = address();
    const moved = address();
    const first = await movedAway(scope, old, moved);
    await contact(scope, old);
    await confirm(scope, old);
    await confirm(scope, moved);

    expect(await unsubscribed(scope, first)).toBe(false);
    expect(await audience(scope)).toEqual({ recipients: 2, unsubscribed: 0 });
  });

  it("lifts the confirmed person's own blocks at old and new addresses", async () => {
    const scope = await community();
    const moved = address();
    const first = await movedAway(scope, address(), moved);
    await unsubscribe(scope, first);
    await confirm(scope, moved);

    expect((await blocks(scope)).map((block) => block.lifted)).toEqual([true, true]);
    expect(await audience(scope)).toEqual({ recipients: 1, unsubscribed: 0 });
  });

  it("changes neither an existing contact's name nor their Inactive status", async () => {
    const scope = await community();
    const email = address();
    const personId = await contact(scope, email);
    await direct`update app.persons set status = 'inactive' where id = ${personId}::uuid`;
    const before = await persons(scope);
    const { token } = await invited(scope, email);
    expect(await persons(scope)).toEqual(before);

    await page("POST", token);
    expect(await persons(scope)).toEqual(before);
    expect((await signUpRows(scope))[0]!.person_id).toBe(personId);
    // A confirmed newsletter brings an Inactive contact into Everyone.
    expect(await audience(scope)).toEqual({ recipients: 1, unsubscribed: 0 });
  });

  it("makes one contact and one row when confirmations race", async () => {
    const scope = await community();
    const email = address();
    const first = await invited(scope, email);
    const same = await Promise.all([page("POST", first.token), page("POST", first.token)]);
    expect(same.map((answer) => answer.status)).toEqual([200, 200]);
    expect(await persons(scope)).toHaveLength(1);
    expect(await signUpRows(scope)).toHaveLength(1);
    expect(await audits(scope)).toHaveLength(1);

    // Two different links for one new address, held together before either creates the contact.
    const other = address();
    state.offsetMs = 0;
    const one = await invited(scope, other);
    state.offsetMs = 61 * 60_000;
    const two = await invited(scope, other);
    let arrived = 0;
    let release!: () => void;
    const both = new Promise<void>((resolve) => {
      release = resolve;
    });
    state.beforeContactCreate = async () => {
      arrived += 1;
      if (arrived === 2) {
        release();
      }
      await both;
    };
    const answers = await Promise.all([page("POST", one.token), page("POST", two.token)]);
    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    expect(await persons(scope)).toHaveLength(2);
    const rows = await signUpRows(scope);
    expect(new Set(rows.slice(1).map((row) => row.person_id)).size).toBe(1);
  });

  it("links nothing and lifts nothing for a deleted contact", async () => {
    const scope = await community();
    const email = address();
    const personId = await contact(scope, email);
    await unsubscribe(scope, personId);
    await hide(personId);
    const { token } = await invited(scope, email);
    const answer = await page("POST", token);

    expect(answer.text).toContain("Please contact Synthetic Parish.");
    expect(await signUpLines(scope)).toEqual([]);
    expect(await persons(scope)).toHaveLength(1);
    expect((await signUpRows(scope))[0]).toMatchObject({ confirmed_at: null, sealed: true });
    expect((await blocks(scope)).map((block) => block.lifted)).toEqual([false]);
    expect(await audits(scope)).toEqual([]);
  });

  it("neither links nor shows a child who has the address", async () => {
    const scope = await community();
    const email = address();
    const childId = await child(scope, email);
    const { token } = await invited(scope, email);
    const opened = await page("GET", token);
    const answer = await page("POST", token);

    expect(`${opened.text}${answer.text}`).not.toContain("Childsentinel");
    expect((await signUpRows(scope))[0]!.person_id).not.toBe(childId);
    expect((await persons(scope)).filter((person) => person.is_minor)).toHaveLength(1);
  });

  it("creates nothing without people.directory", async () => {
    const scope = await community();
    const { token } = await invited(scope);
    await givePlan(scope.orgId, ["communications.email"]);
    // Past the minute the plan is remembered for.
    state.offsetMs = 5 * 60_000;
    const answer = await page("POST", token);

    expect(answer.text).toContain("We couldn&#39;t add you");
    expect(await signUpLines(scope)).toEqual([]);
    expect(await persons(scope)).toEqual([]);
    expect((await signUpRows(scope))[0]!.confirmed_at).toBeNull();
  });

  it("works in a suspended and in a read-only community", async () => {
    const suspended = await community();
    const readOnly = await community({ billing: "active" });
    const first = await invited(suspended);
    const second = await invited(readOnly);
    await suspend(suspended);
    await platform`
      update platform.billing_accounts set stripe_status = 'canceled'
      where organisation_id = ${readOnly.orgId}::uuid
    `;

    for (const [scope, { token }] of [
      [suspended, first],
      [readOnly, second],
    ] as const) {
      expect((await page("POST", token)).status).toBe(200);
      expect((await signUpRows(scope))[0]!.confirmed_at).not.toBeNull();
    }
  });

  it("shows one plain page for a forged or expired link and changes nothing", async () => {
    const scope = await community();
    const { token } = await invited(scope);
    const forged = await page("POST", "A".repeat(43));
    await direct`
      update app.newsletter_sign_ups set created_at = now() - interval '8 days'
      where community_id = ${scope.communityId}::uuid
    `;
    const expired = await page("POST", token);
    const opened = await page("GET", token);
    const nothing = await page("GET", "");

    const plain = (text: string) => text.replace(/nonce[-="]+[A-Za-z0-9+/=]+/g, "");
    for (const answer of [forged, expired, opened, nothing]) {
      expect(answer.status).toBe(404);
      expect(plain(answer.text)).toBe(plain(forged.text));
    }
    expect(await signUpLines(scope)).toEqual([]);
    expect(forged.text).not.toContain("Synthetic Parish");
    expect((await signUpRows(scope))[0]!.confirmed_at).toBeNull();
    expect(await persons(scope)).toEqual([]);
  });

  it("acts only in the community the link was made in", async () => {
    const scope = await community();
    const other = await community();
    const email = address();
    const elsewhere = await contact(other, email);
    await unsubscribe(other, elsewhere);
    const { token } = await invited(scope, email);
    await page("POST", token);

    expect((await blocks(other)).map((block) => block.lifted)).toEqual([false]);
    expect(await audits(other)).toEqual([]);
    expect(await persons(scope)).toHaveLength(1);
  });
});

describe("Contact Details", { timeout: 180_000 }, () => {
  async function session() {
    const signed = await signInWithTotpInProcess(
      identity,
      kms,
      arn(),
      `news-staff-${newId().slice(-12)}@example.test`,
      new Date(),
    );
    userIds.push(signed.userId);
    return signed;
  }

  const status = (communitySlug: string, personId: string, token?: string) =>
    post(
      NEWSLETTER_CONTACT_STATUS,
      { communitySlug, personId },
      { origin: "", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
    );

  it("says confirmed or unsubscribed for an adult, to people.view only", async () => {
    const scope = await community();
    const owner = await session();
    const member = await session();
    await inScope(scope, async (tx) => {
      await bootstrapOwner(tx, {
        now: new Date(),
        userId: owner.userId,
        actorUserId: owner.userId,
      });
      await addMember(tx, member.userId);
    });
    const { email, token } = await invited(scope);
    await page("POST", token);
    const personId = (await persons(scope))[0]!.id;
    const read = async (id: string) => {
      const answer = await status(scope.slug, id, owner.accessToken);
      expect(answer.status).toBe(200);
      return contactNewsletterResponse.parse(JSON.parse(answer.text));
    };

    const confirmed = await read(personId);
    expect(confirmed.unsubscribed).toBe(false);
    expect(confirmed.newsletterConfirmedAt).not.toBeNull();
    await unsubscribe(scope, personId);
    expect((await read(personId)).unsubscribed).toBe(true);

    const childId = await child(scope, email);
    expect((await status(scope.slug, childId, owner.accessToken)).status).toBe(404);
    expect((await status(scope.slug, newId(), owner.accessToken)).status).toBe(404);
    expect((await status(scope.slug, personId, member.accessToken)).status).toBe(403);
    expect((await status(scope.slug, personId)).status).toBe(401);
    expect((await status(scope.slug, personId, "a-support-or-forged-token")).status).toBe(401);
  });
});

describe("the logs", () => {
  it("hold no token, address, name or query", () => {
    const everything = JSON.stringify(logged);
    expect(logged.length).toBeGreaterThan(0);
    for (const value of [GIVEN, FAMILY, "@example.test", "?t=", "synthetic-turnstile-token"]) {
      expect(everything).not.toContain(value);
    }
  });
});
