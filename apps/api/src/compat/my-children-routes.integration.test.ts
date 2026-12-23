import { createHash, generateKeyPairSync, sign as signDer } from "node:crypto";

import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";
import { createFormsRateLimiter } from "@community-hub/forms";
import { withRequest } from "@community-hub/kernel";
import {
  createHousehold,
  createPerson,
  hidePerson,
  listOwnChildrenIn,
  removeOwnChildIn,
} from "@community-hub/people";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { encodeCbor, type Cbor } from "../../../../modules/core/identity/domain/cbor.js";
import { createSessionWithoutRecord } from "../../../../modules/core/identity/infrastructure/session.js";
import { memberHandlers, memberPasskeyConfig, type MemberRouteDeps } from "../member-routes.js";
import { KEY_ARN, REQUEST_ID, ZONE, createCompatHarness } from "../test-support/compat-harness.js";
import { compatAuthRoutes } from "./auth-routes.js";
import { compatFamilyRoutes } from "./family-routes.js";
import { compatMyChildrenRoutes } from "./my-children-routes.js";
import { NOT_AVAILABLE_MESSAGE, TOO_MANY_MESSAGE } from "./router.js";
import { compatSecondStepRoutes } from "./second-step-routes.js";

// Task 5 of the my-children plan: the seven calls through the real routes, over a real database and
// with a software authenticator. The clock is fixed and only the tests move it. All synthetic.

vi.mock("@community-hub/people", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@community-hub/people")>();
  return {
    ...actual,
    listOwnChildrenIn: vi.fn(actual.listOwnChildrenIn),
    removeOwnChildIn: vi.fn(actual.removeOwnChildIn),
  };
});

const h = createCompatHarness({
  createLocalKmsPort,
  createPlaintextDirectSql,
  createPlaintextAppSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
});

type W = Awaited<ReturnType<typeof h.world>>;
type Headers = Record<string, string>;

const START = new Date("2026-12-22T01:00:00.000Z");
const SECOND = 1000;
const MINUTE = 60 * SECOND;
let clock = START;
const at = (ms: number) => {
  clock = new Date(START.getTime() + ms);
};

const FINGERPRINT = Array.from({ length: 32 }, () => "AB").join(":");
const PASSKEY = memberPasskeyConfig(ZONE, {
  iosAppId: "ABCDE12345.example.parishhub",
  androidPackage: "example.parishhub",
  androidCertSha256: [FINGERPRINT],
});

const deps: MemberRouteDeps = {
  ...h.memberDeps,
  now: () => clock,
  limiter: (sql) =>
    createFormsRateLimiter({
      sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
      now: () => clock,
    }),
  passkey: PASSKEY,
};

function routesFor(memberDeps: MemberRouteDeps) {
  const handlers = memberHandlers(memberDeps);
  return [
    ...compatAuthRoutes(h.compatDeps, handlers),
    ...compatFamilyRoutes(h.compatDeps, handlers),
    ...compatSecondStepRoutes(h.compatDeps, handlers),
    ...compatMyChildrenRoutes(h.compatDeps, handlers),
  ];
}
const ROUTES = routesFor(deps);

// ---- A software authenticator ------------------------------------------------------------------

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");
const sha256 = (value: Uint8Array | string): Uint8Array =>
  new Uint8Array(createHash("sha256").update(value).digest());
const concat = (parts: Uint8Array[]): Uint8Array => new Uint8Array(Buffer.concat(parts));

function authenticator() {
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
  const credentialId = new Uint8Array(sha256(newId()));
  let signCount = 0;

  const clientData = (type: string, challenge: string, origin: string) =>
    new TextEncoder().encode(JSON.stringify({ type, challenge, origin }));
  const authData = (flags: number, count: number, attested?: Uint8Array) => {
    const counter = new Uint8Array(4);
    new DataView(counter.buffer).setUint32(0, count);
    return concat([sha256(ZONE), Uint8Array.of(flags), counter, ...(attested ? [attested] : [])]);
  };

  return {
    id: b64(credentialId),
    register(challenge: string, origin = `https://${ZONE}`) {
      const length = new Uint8Array(2);
      new DataView(length.buffer).setUint16(0, credentialId.byteLength);
      const data = authData(0x45, 0, concat([new Uint8Array(16), length, credentialId, cose]));
      return {
        clientDataJSON: b64(clientData("webauthn.create", challenge, origin)),
        attestationObject: b64(
          encodeCbor(
            new Map<Cbor, Cbor>([
              ["fmt", "none"],
              ["attStmt", new Map<Cbor, Cbor>()],
              ["authData", data],
            ]),
          ),
        ),
      };
    },
    assert(challenge: string, origin = `https://${ZONE}`) {
      signCount += 1;
      const data = authData(0x05, signCount);
      const client = clientData("webauthn.get", challenge, origin);
      return {
        credentialId: b64(credentialId),
        clientDataJSON: b64(client),
        authenticatorData: b64(data),
        signature: b64(
          new Uint8Array(
            signDer("sha256", concat([data, sha256(client)]), {
              key: privateKey,
              dsaEncoding: "der",
            }),
          ),
        ),
      };
    },
  };
}

// ---- Fixtures ----------------------------------------------------------------------------------

async function inTenant<T>(w: W, run: (tx: AppTransaction) => Promise<T>): Promise<T> {
  return withRequest({ requestId: REQUEST_ID }, () =>
    withAppTransaction(h.app, { orgId: w.orgId, communityId: w.communityId }, run),
  );
}

type Parent = {
  personId: string;
  userId: string;
  email: string;
  token: string;
  auth: Headers;
};

async function parishioner(w: W, name: [string, string] = ["Mary", "Quillfeather"]) {
  const email = h.address();
  const personId = await inTenant(w, async (tx) => {
    const { householdId } = await createHousehold(tx, h.kms, KEY_ARN, {
      now: clock,
      label: `${name[1]} Family`,
      actorUserId: null,
    });
    const made = await createPerson(tx, h.kms, KEY_ARN, {
      now: clock,
      declaredAdult: true,
      householdId,
      dateOfBirth: null,
      givenName: name[0],
      familyName: name[1],
      email,
      phone: null,
      address: null,
      actorUserId: null,
      source: "manual",
    });
    return made.personId;
  });
  const { token, userId } = await h.signIn(w, email);
  const parent: Parent = {
    personId,
    userId,
    email,
    token,
    auth: { authorization: `Bearer ${token}` },
  };
  return parent;
}

async function call(
  w: W,
  method: string,
  path: string,
  who: { auth: Headers } | undefined,
  json?: unknown,
) {
  const answer = await h.call(w, method, path, {
    headers: who?.auth ?? {},
    ...(json === undefined ? {} : { json }),
  });
  expect(answer.headers.get("cache-control"), `${method} ${path}`).toBe("no-store");
  return answer;
}

const STEP = "/mobile-app/second-step";
const state = (w: W, who?: Parent, base = "/api") => call(w, "GET", `${base}${STEP}`, who);
const setUpOptions = (w: W, who?: Parent, base = "/api") =>
  call(w, "POST", `${base}${STEP}/set-up/options`, who);
const setUp = (w: W, who: Parent | undefined, body: unknown, base = "/api") =>
  call(w, "POST", `${base}${STEP}/set-up`, who, body);
const confirmOptions = (w: W, who?: Parent, base = "/api") =>
  call(w, "POST", `${base}${STEP}/confirm/options`, who);
const confirm = (w: W, who: Parent | undefined, body: unknown, base = "/api") =>
  call(w, "POST", `${base}${STEP}/confirm`, who, body);
const list = (w: W, who?: Parent, base = "/api") =>
  call(w, "GET", `${base}/mobile-app/my-children`, who);
const remove = (w: W, who: Parent | undefined, id: string, base = "/api") =>
  call(w, "DELETE", `${base}/mobile-app/my-children/${id}`, who);

/** The seven calls, each as one function of the caller. */
const seven = (w: W, who: Parent | undefined, base = "/api") => [
  () => state(w, who, base),
  () => setUpOptions(w, who, base),
  () => setUp(w, who, {}, base),
  () => confirmOptions(w, who, base),
  () => confirm(w, who, {}, base),
  () => list(w, who, base),
  () => remove(w, who, newId(), base),
];

type Data = { success: boolean; data: Record<string, unknown> };
const data = (answer: { json: Record<string, unknown> | null }) => (answer.json as Data).data;

async function setUpPasskey(w: W, who: Parent, key = authenticator(), base = "/api") {
  const options = await setUpOptions(w, who, base);
  expect(options.status, options.text).toBe(200);
  const done = await setUp(w, who, key.register(data(options).challenge as string), base);
  expect(done.status, done.text).toBe(200);
  return { key, done, options };
}

async function confirmStep(
  w: W,
  who: Parent,
  key: ReturnType<typeof authenticator>,
  base = "/api",
) {
  const options = await confirmOptions(w, who, base);
  expect(options.status, options.text).toBe(200);
  const done = await confirm(w, who, key.assert(data(options).challenge as string), base);
  return { done, options };
}

async function addChild(w: W, who: Parent, body: Record<string, unknown>): Promise<string> {
  const made = await call(w, "POST", "/api/mobile-app/family-members/add", who, body);
  expect(made.status, made.text).toBe(200);
  return data(made).id as string;
}

const resetLimits = (w: W) =>
  h.direct`delete from app.public_rate_limits where org_id = ${w.orgId}::uuid`;

const readOnly = (w: W) =>
  h.platform`
    update platform.billing_accounts set stripe_status = 'canceled'
    where organisation_id = ${w.orgId}::uuid
  `;

const hidden = async (id: string) => {
  const rows = await h.direct<{ hidden: boolean }[]>`
    select deleted_at is not null as hidden from app.persons where id = ${id}::uuid
  `;
  return rows[0]?.hidden;
};

const UNAUTHENTICATED = { message: "Unauthenticated." };
const UNAUTHORIZED = { success: false, message: "Unauthorized" };
const UNAVAILABLE = { success: false, message: NOT_AVAILABLE_MESSAGE };
const CHILD_NOT_FOUND = { success: false, message: "Child not found" };
const TOO_MANY = { success: false, message: TOO_MANY_MESSAGE };
const REFUSALS = {
  sign_in_again: {
    success: false,
    code: "sign_in_again",
    message: "Please sign in again with a new email code, then set up your passkey.",
  },
  second_step_required: {
    success: false,
    code: "second_step_required",
    message: "Confirm with your passkey to continue.",
  },
  not_set_up: {
    success: false,
    code: "not_set_up",
    message: "No passkey is set up for this account yet.",
  },
  too_many_passkeys: {
    success: false,
    code: "too_many_passkeys",
    message: "You have too many passkeys. Please contact your parish to reset them.",
  },
  not_confirmed: {
    success: false,
    code: "not_confirmed",
    message: "We could not confirm your passkey. Please try again.",
  },
};

const noPeopleRead = () => {
  expect(vi.mocked(listOwnChildrenIn)).not.toHaveBeenCalled();
  expect(vi.mocked(removeOwnChildIn)).not.toHaveBeenCalled();
};

describe("the app's second step and my children, real database", { timeout: 240_000 }, () => {
  beforeAll(async () => {
    await h.start();
    h.setRoutes(ROUTES);
  });
  beforeEach(() => {
    at(0);
    vi.mocked(listOwnChildrenIn).mockClear();
    vi.mocked(removeOwnChildIn).mockClear();
    h.setRoutes(ROUTES);
  });
  afterAll(async () => {
    await h.stop();
  });

  it("sets up, confirms, lists and removes, at both path versions", async () => {
    for (const base of ["/api", "/api/v1"]) {
      const w = await h.world(base === "/api" ? "mc-a" : "mc-b");
      at(0);
      const m = await parishioner(w);
      const boy = await addChild(w, m, {
        name: "Pip Quillfeather",
        relationship: "Son",
        birth_year: 2018,
        gender: "male",
      });
      at(SECOND);
      const girl = await addChild(w, m, {
        name: "Rose Quillfeather",
        relationship: "Daughter",
        dob: "2019-03-04",
      });

      const before = await state(w, m, base);
      expect(before.status).toBe(200);
      expect(before.json).toEqual({
        success: true,
        data: { set_up: false, open_until: null, can_set_up: true },
      });

      const key = authenticator();
      const { options, done } = await setUpPasskey(w, m, key, base);
      expect(options.json).toEqual({
        success: true,
        data: {
          challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) as unknown,
          rp: { id: ZONE, name: "Community Hub" },
          user: {
            id: b64(new Uint8Array(Buffer.from(m.userId.replaceAll("-", ""), "hex"))),
            name: m.email,
            displayName: m.email,
          },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          attestation: "none",
          authenticatorSelection: { userVerification: "required", residentKey: "required" },
          excludeCredentials: [],
        },
      });
      const openUntil = new Date(clock.getTime() + 5 * MINUTE).toISOString();
      expect(done.json).toEqual({ success: true, data: { open_until: openUntil } });
      expect((await state(w, m, base)).json).toEqual({
        success: true,
        data: { set_up: true, open_until: openUntil, can_set_up: true },
      });

      const listed = await list(w, m, base);
      expect(listed.status, listed.text).toBe(200);
      expect(listed.json).toEqual({
        success: true,
        data: {
          children: [
            {
              id: boy,
              name: "Pip Quillfeather",
              relationship: "Son",
              date_of_birth: null,
              birth_year: 2018,
              gender: "Male",
            },
            {
              id: girl,
              name: "Rose Quillfeather",
              relationship: "Daughter",
              date_of_birth: "2019-03-04",
              birth_year: null,
              gender: null,
            },
          ],
        },
      });
      // Exactly the id and the five fields.
      for (const child of data(listed).children as Record<string, unknown>[]) {
        expect(Object.keys(child).sort()).toEqual(
          ["birth_year", "date_of_birth", "gender", "id", "name", "relationship"].sort(),
        );
      }

      // The installed app's family calls are as they were: no child listed, and no removal.
      const family = await call(w, "GET", `${base}/mobile-app/family-members`, m);
      expect(family.text).not.toContain("Pip");
      const refused = await call(w, "DELETE", `${base}/mobile-app/family-members/${boy}`, m);
      expect(refused.status).toBe(404);
      expect(await hidden(boy)).toBe(false);

      // Closed after five minutes; a confirmation opens it again.
      at(6 * MINUTE);
      const closed = await list(w, m, base);
      expect(closed.status).toBe(403);
      expect(closed.json).toEqual(REFUSALS.second_step_required);
      const confirmed = await confirmStep(w, m, key, base);
      expect(confirmed.options.json).toEqual({
        success: true,
        data: {
          challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) as unknown,
          rpId: ZONE,
          userVerification: "required",
          allowCredentials: [{ type: "public-key", id: key.id }],
        },
      });
      expect(confirmed.done.status, confirmed.done.text).toBe(200);
      expect(confirmed.done.json).toEqual({
        success: true,
        data: { open_until: new Date(clock.getTime() + 5 * MINUTE).toISOString() },
      });

      const removed = await remove(w, m, boy.toUpperCase(), base);
      expect(removed.status, removed.text).toBe(200);
      expect(removed.json).toEqual({
        success: true,
        message: "Your child's record was removed. Your parish can restore it for 30 days.",
      });
      expect(await hidden(boy)).toBe(true);
      const again = await remove(w, m, boy, base);
      expect(again.status).toBe(404);
      expect(again.json).toEqual(CHILD_NOT_FOUND);
      expect((data(await list(w, m, base)).children as { id: string }[]).map((c) => c.id)).toEqual([
        girl,
      ]);
    }
  });

  it("answers each refusal with its own status and body", async () => {
    const w = await h.world("mc-refusals");
    const m = await parishioner(w);
    const other = await parishioner(w, ["Robin", "Other"]);
    const theirs = await addChild(w, other, {
      name: "Kit Other",
      relationship: "Son",
      birth_year: 2018,
    });

    for (const answer of [await confirmOptions(w, m), await confirm(w, m, {})]) {
      expect(answer.status).toBe(409);
      expect(answer.json).toEqual(REFUSALS.not_set_up);
    }

    at(10 * MINUTE + SECOND);
    const stale = await setUpOptions(w, m);
    expect(stale.status).toBe(403);
    expect(stale.json).toEqual(REFUSALS.sign_in_again);
    const staleDone = await setUp(w, m, authenticator().register("AAAA"));
    expect(staleDone.json).toEqual(REFUSALS.sign_in_again);
    expect((await state(w, m)).json).toEqual({
      success: true,
      data: { set_up: false, open_until: null, can_set_up: false },
    });

    at(0);
    await resetLimits(w);
    const { key } = await setUpPasskey(w, m);
    for (const id of [newId(), "not-an-id", m.personId, theirs]) {
      const answer = await remove(w, m, id);
      expect(answer.status, id).toBe(404);
      expect(answer.json).toEqual(CHILD_NOT_FOUND);
    }
    expect(await hidden(theirs)).toBe(false);

    // Every failed set-up or confirmation is one identical answer, whatever was wrong.
    await resetLimits(w);
    const good = key.register("AAAA");
    const badSetUps: unknown[] = [
      undefined,
      {},
      "text",
      { ...good, clientDataJSON: 7 },
      { ...good, clientDataJSON: "not base64url!" },
      { ...good, attestationObject: "A".repeat(12_289) },
      { clientDataJSON: "AAAA", attestationObject: "AAAA" },
      good,
    ];
    for (const body of badSetUps) {
      await resetLimits(w);
      const answer = await setUp(w, m, body);
      expect(answer.status, JSON.stringify(body)?.slice(0, 80)).toBe(422);
      expect(answer.json).toEqual(REFUSALS.not_confirmed);
    }
    await resetLimits(w);
    const challenge = data(await setUpOptions(w, m)).challenge as string;
    const wrongOrigin = await setUp(
      w,
      m,
      authenticator().register(challenge, `https://stmary.${ZONE}`),
    );
    expect(wrongOrigin.json).toEqual(REFUSALS.not_confirmed);

    for (const body of [
      undefined,
      {},
      { ...key.assert("AAAA"), signature: "a b" },
      { ...key.assert("AAAA"), credentialId: "A".repeat(1_365) },
      {
        credentialId: key.id,
        clientDataJSON: "AAAA",
        authenticatorData: "AAAA",
        signature: "AAAA",
      },
      authenticator().assert("AAAA"),
    ]) {
      await resetLimits(w);
      const answer = await confirm(w, m, body);
      expect(answer.status).toBe(422);
      expect(answer.json).toEqual(REFUSALS.not_confirmed);
    }

    // A second passkey needs the step open, and a sixth is refused.
    await resetLimits(w);
    for (let n = 1; n < 5; n += 1) {
      await resetLimits(w);
      await setUpPasskey(w, m);
    }
    await resetLimits(w);
    const sixth = await setUpOptions(w, m);
    expect(sixth.status).toBe(409);
    expect(sixth.json).toEqual(REFUSALS.too_many_passkeys);
    at(6 * MINUTE);
    for (const answer of [await setUpOptions(w, m), await setUp(w, m, {})]) {
      expect(answer.status).toBe(403);
      expect(answer.json).toEqual(REFUSALS.second_step_required);
    }
  });

  it("reads no child before the second step passes", async () => {
    const w = await h.world("mc-step");
    const m = await parishioner(w);
    const child = await addChild(w, m, {
      name: "Pip Quillfeather",
      relationship: "Son",
      birth_year: 2018,
    });
    const listed = await list(w, m);
    expect(listed.status).toBe(403);
    expect(listed.json).toEqual(REFUSALS.second_step_required);
    noPeopleRead();
    const removed = await remove(w, m, child);
    expect(removed.status).toBe(403);
    expect(removed.json).toEqual(REFUSALS.second_step_required);
    noPeopleRead();
    expect(await hidden(child)).toBe(false);

    // Open on one sign-in only: another phone of the same account stays closed.
    const { key } = await setUpPasskey(w, m);
    const phone = await h.signIn(w, m.email);
    const second = { ...m, auth: { authorization: `Bearer ${phone.token}` } };
    expect((await list(w, second)).status).toBe(403);
    expect((await remove(w, second, child)).status).toBe(403);
    noPeopleRead();
    await confirmStep(w, second, key);
    expect((await list(w, second)).status).toBe(200);
    expect(vi.mocked(listOwnChildrenIn)).toHaveBeenCalledTimes(1);

    // Closed again at 5 minutes and 1 second.
    vi.mocked(listOwnChildrenIn).mockClear();
    at(5 * MINUTE + SECOND);
    expect((await list(w, m)).status).toBe(403);
    noPeopleRead();
  });

  it("answers the same, byte for byte, for a parent and for someone with no children", async () => {
    const w = await h.world("mc-same");
    const parent = await parishioner(w);
    await addChild(w, parent, { name: "Pip Quillfeather", relationship: "Son", birth_year: 2018 });
    const none = await parishioner(w, ["Noel", "Lone"]);
    const id = newId();
    for (const run of [
      (who: Parent) => state(w, who),
      (who: Parent) => list(w, who),
      (who: Parent) => remove(w, who, id),
    ]) {
      const a = await run(parent);
      const b = await run(none);
      expect([a.status, a.text]).toEqual([b.status, b.text]);
    }
  });

  it("checks in the spec's order", async () => {
    const w = await h.world("mc-order");
    const m = await parishioner(w);
    // A malformed id comes before the session.
    const early = await remove(w, undefined, "nope");
    expect(early.status).toBe(404);
    expect(early.json).toEqual(CHILD_NOT_FOUND);
    // The session comes before the limit: use the limit up, then call with no token.
    for (let n = 0; n < 10; n += 1) {
      await setUpOptions(w, m);
    }
    expect((await setUpOptions(w, m)).status).toBe(429);
    expect((await setUpOptions(w, undefined)).status).toBe(401);
    // The limit comes before the community and its settings.
    h.setRoutes(routesFor({ ...deps, passkey: undefined }));
    const limited = await setUpOptions(w, m);
    expect(limited.status).toBe(429);
    expect(limited.json).toEqual(TOO_MANY);
    // The community and settings come before the member.
    await h.direct`
      update app.organisation_members set status = 'deactivated'
      where org_id = ${w.orgId}::uuid and user_id = ${m.userId}::uuid
    `;
    await resetLimits(w);
    expect((await list(w, m)).json).toEqual(UNAVAILABLE);
    // The member comes before the second step.
    h.setRoutes(ROUTES);
    const blocked = await list(w, m);
    expect(blocked.status).toBe(401);
    expect(blocked.json).toEqual(UNAUTHORIZED);
    noPeopleRead();
  });

  it("answers all seven with 404 while the settings are unset", async () => {
    const w = await h.world("mc-unset");
    const m = await parishioner(w);
    h.setRoutes(routesFor({ ...deps, passkey: undefined }));
    for (const base of ["/api", "/api/v1"]) {
      await resetLimits(w);
      for (const run of seven(w, m, base)) {
        const answer = await run();
        expect(answer.status).toBe(404);
        expect(answer.json).toEqual(UNAVAILABLE);
      }
    }
    noPeopleRead();
  });

  it("answers 404 for a community without household records or mobile listing", async () => {
    const w = await h.world("mc-nohh", true, true, false);
    const email = h.address();
    await h.contact(w, { email });
    const { token } = await h.signIn(w, email);
    const who = { auth: { authorization: `Bearer ${token}` } } as unknown as Parent;
    for (const run of seven(w, who)) {
      const answer = await run();
      expect(answer.status).toBe(404);
      expect(answer.json).toEqual(UNAVAILABLE);
    }
  });

  it("refuses every other kind of session and another community's token on all seven", async () => {
    const w = await h.world("mc-kinds");
    const elsewhere = await h.world("mc-kinds2");
    const m = await parishioner(w);
    const stranger = await parishioner(elsewhere);
    const tokens: (Parent | undefined)[] = [undefined, stranger];
    tokens.push({ ...m, auth: { authorization: "Bearer not-a-token" } });
    for (const kind of ["tenant", "operator", "enrolment", "second_factor", "support"] as const) {
      // A support session is made from an operator one, bound to this community.
      const made = kind === "support" ? "operator" : kind;
      const session = await createSessionWithoutRecord(h.identity, h.kms, KEY_ARN, {
        userId: m.userId,
        kind: made,
        now: clock,
        ...(made === "tenant" ? { factor: "otp_totp" as const } : {}),
        ...(made === "operator"
          ? { absoluteExpiresAt: new Date(clock.getTime() + 60 * MINUTE) }
          : {}),
      } as Parameters<typeof createSessionWithoutRecord>[3]);
      if (kind === "support") {
        const changed = await h.direct`
          update identity.sessions
          set kind = 'support', support_org_id = ${w.orgId}::uuid,
            support_community_id = ${w.communityId}::uuid, operator_family = ${newId()}::uuid
          where user_id = ${m.userId}::uuid and kind = 'operator'
            and access_expires_at = (
              select max(access_expires_at) from identity.sessions
              where user_id = ${m.userId}::uuid and kind = 'operator'
            )
          returning id
        `;
        expect(changed.length).toBeGreaterThan(0);
      }
      tokens.push({ ...m, auth: { authorization: `Bearer ${session.accessToken}` } });
    }
    for (const who of tokens) {
      for (const run of seven(w, who)) {
        const answer = await run();
        expect(answer.status).toBe(401);
        expect(answer.json).toEqual(UNAUTHENTICATED);
      }
    }
    noPeopleRead();
  });

  it("refuses a blocked member and a deleted contact on all seven", async () => {
    const w = await h.world("mc-blocked");
    const blocked = await parishioner(w);
    const gone = await parishioner(w, ["Dee", "Deleted"]);
    await setUpPasskey(w, blocked);
    await setUpPasskey(w, gone);
    await h.direct`
      update app.organisation_members set status = 'deactivated'
      where org_id = ${w.orgId}::uuid and user_id = ${blocked.userId}::uuid
    `;
    await inTenant(w, (tx) => hidePerson(tx, { personId: gone.personId, actorUserId: newId() }));
    for (const who of [blocked, gone]) {
      await resetLimits(w);
      for (const run of seven(w, who)) {
        const answer = await run();
        expect(answer.status).toBe(401);
        expect(answer.json).toEqual(UNAUTHORIZED);
      }
    }
    noPeopleRead();
  });

  it("works in billing read-only, except to remove", async () => {
    const w = await h.world("mc-readonly");
    const m = await parishioner(w);
    const child = await addChild(w, m, {
      name: "Pip Quillfeather",
      relationship: "Son",
      birth_year: 2018,
    });
    await readOnly(w);
    const { key } = await setUpPasskey(w, m);
    expect((await state(w, m)).status).toBe(200);
    expect((await confirmStep(w, m, key)).done.status).toBe(200);
    expect((await list(w, m)).status).toBe(200);
    const removed = await remove(w, m, child);
    expect(removed.status).toBe(404);
    expect(removed.json).toEqual(UNAVAILABLE);
    expect(await hidden(child)).toBe(false);
  });

  it("limits the four step calls to 10 a minute together", async () => {
    const w = await h.world("mc-rate-step");
    const m = await parishioner(w);
    const calls = [
      () => setUpOptions(w, m),
      () => setUp(w, m, {}),
      () => confirmOptions(w, m),
      () => confirm(w, m, {}),
    ];
    for (let n = 0; n < 10; n += 1) {
      expect((await (calls[n % 4] as (typeof calls)[number])()).status).not.toBe(429);
    }
    for (const run of calls) {
      const over = await run();
      expect(over.status).toBe(429);
      expect(over.json).toEqual(TOO_MANY);
      expect(over.headers.get("retry-after")).toBe("60");
    }
    // The reads have their own limit, and so does another account.
    expect((await state(w, m)).status).toBe(200);
    const other = await parishioner(w, ["Robin", "Other"]);
    expect((await setUpOptions(w, other)).status).toBe(200);
    at(MINUTE);
    expect((await setUpOptions(w, m)).status).not.toBe(429);
  });

  it("limits the list and the state read to 30 a minute together", async () => {
    const w = await h.world("mc-rate-list");
    const m = await parishioner(w);
    for (let n = 0; n < 15; n += 1) {
      expect((await state(w, m)).status).toBe(200);
      expect((await list(w, m)).status).toBe(403);
    }
    for (const over of [await list(w, m), await state(w, m)]) {
      expect(over.status).toBe(429);
      expect(over.json).toEqual(TOO_MANY);
    }
  });

  it("shares the family limit of 10 a minute with a removal", async () => {
    const w = await h.world("mc-rate-remove");
    const m = await parishioner(w);
    await setUpPasskey(w, m);
    for (let n = 0; n < 9; n += 1) {
      expect((await remove(w, m, newId())).status).toBe(404);
    }
    await addChild(w, m, { name: "Pip Quillfeather", relationship: "Son", birth_year: 2018 });
    const over = await remove(w, m, newId());
    expect(over.status).toBe(429);
    expect(over.json).toEqual(TOO_MANY);
  });

  it("shows no child when the audit row cannot be written", async () => {
    const w = await h.world("mc-noaudit");
    const m = await parishioner(w);
    await addChild(w, m, { name: "Pip Quillfeather", relationship: "Son", birth_year: 2018 });
    await setUpPasskey(w, m);
    await h.direct`
      create or replace function app.refuse_guardian_viewed() returns trigger language plpgsql as
      $$ begin raise exception 'synthetic audit failure'; end $$
    `;
    await h.direct`
      create trigger refuse_guardian_viewed before insert on app.audit_events
      for each row when (new.action = 'people.minor.guardian_viewed')
      execute function app.refuse_guardian_viewed()
    `;
    try {
      const answer = await list(w, m);
      expect(answer.status).toBe(503);
      expect(answer.json).toEqual({
        success: false,
        message: "The service is unavailable. Please try again.",
      });
      expect(answer.text).not.toContain("Pip");
    } finally {
      await h.direct`drop trigger refuse_guardian_viewed on app.audit_events`;
      await h.direct`drop function app.refuse_guardian_viewed()`;
    }
  });

  it("puts no name, date, address or passkey id in a log line or an audit row", async () => {
    const w = await h.world("mc-canary");
    const m = await parishioner(w, ["Zebedee", "Canaryfeather"]);
    const child = await addChild(w, m, {
      name: "Xanthe Canaryfeather",
      relationship: "Daughter",
      dob: "2019-03-04",
    });
    h.logs.length = 0;
    const { key } = await setUpPasskey(w, m);
    await confirmStep(w, m, key);
    expect((await list(w, m)).status).toBe(200);
    expect((await remove(w, m, child)).status).toBe(200);
    await h.drain();
    const logs = JSON.stringify(h.logs);
    const audit = JSON.stringify(
      await h.direct`
        select row_to_json(a)::text as t from app.audit_events a where org_id = ${w.orgId}::uuid
      `,
    );
    expect(h.logs.length).toBeGreaterThan(0);
    for (const canary of ["Xanthe", "Zebedee", "Canaryfeather", "2019-03-04", m.email, key.id]) {
      expect(logs).not.toContain(canary);
      expect(audit).not.toContain(canary);
    }
  });
});
