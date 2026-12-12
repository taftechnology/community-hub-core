import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BillingReadOnly } from "@community-hub/billing";
import { withRequest } from "@community-hub/kernel";
import { SupportError } from "@community-hub/support";
import { beforeEach, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({
  readSession: vi.fn(),
  readUserEmails: vi.fn(),
}));

const tenancy = vi.hoisted(() => ({
  findCommunityBySlug: vi.fn(),
  isCommunitySuspended: vi.fn(async () => false),
}));

const access = vi.hoisted(() => ({
  holdsAnyGrant: vi.fn(),
}));

const billing = vi.hoisted(() => ({
  assertWritable: vi.fn(),
}));

const support = vi.hoisted(() => ({
  createRequest: vi.fn(),
  listRequests: vi.fn(),
}));

const db = vi.hoisted(() => ({
  withAppTransaction: vi.fn(),
  appendAuditEvent: vi.fn(async () => ({ id: "audit-1", seq: "1" })),
}));

vi.mock("@community-hub/identity", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/identity")>("@community-hub/identity");
  return {
    ...actual,
    readSession: identity.readSession,
    readUserEmails: identity.readUserEmails,
  };
});

vi.mock("@community-hub/tenancy", () => tenancy);

vi.mock("@community-hub/access", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/access")>("@community-hub/access");
  return { ...actual, holdsAnyGrant: access.holdsAnyGrant };
});

vi.mock("@community-hub/billing", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/billing")>("@community-hub/billing");
  return { ...actual, assertWritable: billing.assertWritable };
});

vi.mock("@community-hub/support", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/support")>("@community-hub/support");
  return {
    ...actual,
    createRequest: support.createRequest,
    listRequests: support.listRequests,
  };
});

vi.mock("@community-hub/db", async () => {
  const actual = await vi.importActual<typeof import("@community-hub/db")>("@community-hub/db");
  return {
    ...actual,
    withAppTransaction: db.withAppTransaction,
    appendAuditEvent: db.appendAuditEvent,
  };
});

import { readServiceEnv, type ServiceEnv } from "./env.js";
import type { RouteContext } from "./gate.js";
import { startServer } from "./server.js";
import { supportRoutes, type SupportDeps } from "./support-routes.js";

const API_HOSTNAME = "au.api.example.test";
const REQUEST_ID = "77777777-7777-4777-8777-777777777777";
const USER = "00000000-0000-4000-8000-000000000002";
const OTHER_USER = "00000000-0000-4000-8000-000000000003";
const ORG = "00000000-0000-4000-8000-000000000010";
const COMMUNITY = "00000000-0000-4000-8000-000000000020";
const SUPPORT_ID = "00000000-0000-4000-8000-0000000000a1";
const SLUG = "parish-of-st-mary";
const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");
const FIXED_NOW = new Date("2026-12-10T10:00:00Z");
const TOKEN = "valid-token-example";
const REFERENCE = "SR-7KQ4-M2XD-9H3W";
const SENDER_ADDRESS = "sender@example.test";
const OTHER_ADDRESS = "colleague@example.test";
// Split so no secret scanner matches a fixture.
const SUBJECT_SENTINEL = "SUBJECT-" + "SENTINEL-1";
const MESSAGE_SENTINEL = "MESSAGE-" + "SENTINEL-2";
const NAME_SENTINEL = "NAME-" + "SENTINEL-3";
const CREATE_PATH = "/v1/support/requests/create";
const LIST_PATH = "/v1/support/requests/list";

const pem = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "../certs/rds-ap-southeast-2-bundle.pem"),
  "utf8",
);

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
      PGHOST: "db.internal",
      PGDATABASE: "communityhub",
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
    throw new Error("synthetic env failed");
  }
  return read.env;
}

type LogCall = { message: string; fields?: Record<string, unknown> };

function createBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    communitySlug: SLUG,
    category: "problem",
    subject: SUBJECT_SENTINEL,
    message: MESSAGE_SENTINEL,
    confirmedNoPersonalDetails: true,
    ...extra,
  };
}

describe("support routes unit tests", () => {
  const logCalls: LogCall[] = [];
  const checkout = vi.fn();
  const send = vi.fn();

  function makeDeps(overrides: Partial<SupportDeps> = {}): SupportDeps {
    return {
      checkout: checkout as unknown as SupportDeps["checkout"],
      kms: {} as SupportDeps["kms"],
      keyArn: KEY_ARN,
      now: () => FIXED_NOW,
      apiHostname: API_HOSTNAME,
      log: (message, fields) => {
        logCalls.push(fields !== undefined ? { message, fields } : { message });
      },
      guardLog: () => undefined,
      enabled: true,
      receiptMail: { send },
      ...overrides,
    };
  }

  function route(pathName: string, bound: SupportDeps = makeDeps()) {
    const found = supportRoutes(bound).find((item) => item.pattern === pathName);
    if (found === undefined) {
      throw new Error(`Route not found: ${pathName}`);
    }
    return found;
  }

  async function call(
    pathName: string,
    body: unknown,
    options: {
      authorization?: string;
      hostname?: string;
      deps?: SupportDeps;
      contentType?: string;
      query?: string;
      billing?: RouteContext["billing"];
    } = {},
  ): Promise<Response> {
    const target = route(pathName, options.deps ?? makeDeps());
    const headers = new Headers({
      "x-community-hub-hostname": options.hostname ?? API_HOSTNAME,
    });
    const contentType = options.contentType ?? "application/json";
    if (contentType !== "") {
      headers.set("content-type", contentType);
    }
    const authorization = options.authorization ?? `Bearer ${TOKEN}`;
    if (authorization !== "") {
      headers.set("authorization", authorization);
    }
    const request = new Request(`http://127.0.0.1${pathName}${options.query ?? ""}`, {
      method: "POST",
      headers,
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const context: RouteContext = {
      pattern: target.pattern,
      billing: options.billing ?? target.billing,
    };
    return withRequest({ requestId: REQUEST_ID }, async () => target.handle(request, context));
  }

  function summary() {
    return {
      id: SUPPORT_ID,
      reference: REFERENCE,
      category: "problem" as const,
      subject: SUBJECT_SENTINEL,
      status: "open" as const,
      createdAt: FIXED_NOW,
      updatedAt: FIXED_NOW,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    logCalls.length = 0;
    checkout.mockImplementation((_role: string, run: (sql: unknown) => Promise<unknown>) =>
      run({}),
    );
    send.mockResolvedValue(undefined);
    identity.readSession.mockResolvedValue({ userId: USER });
    identity.readUserEmails.mockImplementation(
      async (_s: unknown, _k: unknown, _a: unknown, ids) => {
        const map = new Map<string, string>();
        for (const id of ids as string[]) {
          map.set(id, id === USER ? SENDER_ADDRESS : OTHER_ADDRESS);
        }
        return map;
      },
    );
    tenancy.findCommunityBySlug.mockResolvedValue({ id: COMMUNITY, organisationId: ORG });
    tenancy.isCommunitySuspended.mockResolvedValue(false);
    access.holdsAnyGrant.mockResolvedValue(true);
    billing.assertWritable.mockResolvedValue(undefined);
    db.withAppTransaction.mockImplementation((_sql, _scope, callback) => callback({} as never));
    db.appendAuditEvent.mockResolvedValue({ id: "audit-1", seq: "1" });
    support.createRequest.mockResolvedValue({
      id: SUPPORT_ID,
      reference: REFERENCE,
      status: "open",
      createdAt: FIXED_NOW,
    });
    support.listRequests.mockResolvedValue({ requests: [summary()], nextCursor: null });
  });

  describe("the route list", () => {
    it("pin 73: has only POST routes with no query string in the pattern, marked write for create and read for list", () => {
      const routes = supportRoutes(makeDeps());
      expect(routes.map((item) => `${item.method} ${item.pattern}`)).toEqual([
        `POST ${CREATE_PATH}`,
        `POST ${LIST_PATH}`,
      ]);
      for (const item of routes) {
        expect(item.method).toBe("POST");
        expect(item.pattern).not.toContain("?");
        expect(item.surface).toBe("tenant");
      }
      expect(route(CREATE_PATH).billing).toBe("write");
      expect(route(LIST_PATH).billing).toBe("read");
    });
  });

  describe("the switch", () => {
    const off = () => makeDeps({ enabled: false });

    it("pin 46: with the setting off create and list answer 404 empty before any other work", async () => {
      for (const [pathName, body] of [
        [CREATE_PATH, createBody()],
        [LIST_PATH, { communitySlug: SLUG }],
      ] as const) {
        const response = await call(pathName, body, { deps: off() });
        expect(response.status).toBe(404);
        expect(await response.text()).toBe("");
      }
      // A bad body and no session still answer 404, not 400 or 401: the switch is first.
      const bad = await call(CREATE_PATH, "not json", { deps: off(), authorization: "" });
      expect(bad.status).toBe(404);
      const foreign = await call(
        LIST_PATH,
        { communitySlug: SLUG },
        {
          deps: off(),
          hostname: "foreign.example.test",
        },
      );
      expect(foreign.status).toBe(404);

      expect(checkout).not.toHaveBeenCalled();
      expect(identity.readSession).not.toHaveBeenCalled();
      expect(tenancy.findCommunityBySlug).not.toHaveBeenCalled();
      expect(db.withAppTransaction).not.toHaveBeenCalled();
      expect(db.appendAuditEvent).not.toHaveBeenCalled();
      expect(support.createRequest).not.toHaveBeenCalled();
      expect(support.listRequests).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    });

    it("pin 48: with the setting on create answers 201 and list answers 200", async () => {
      const created = await call(CREATE_PATH, createBody());
      expect(created.status).toBe(201);
      const listed = await call(LIST_PATH, { communitySlug: SLUG });
      expect(listed.status).toBe(200);
    });
  });

  describe("guards", () => {
    const bodies = [
      [CREATE_PATH, createBody()],
      [LIST_PATH, { communitySlug: SLUG }],
    ] as const;

    it.each(bodies)(
      "%s answers 404 empty on a foreign host, before the session is read",
      async (pathName, body) => {
        const response = await call(pathName, body, { hostname: "foreign.example.test" });
        expect(response.status).toBe(404);
        expect(await response.text()).toBe("");
        expect(identity.readSession).not.toHaveBeenCalled();
      },
    );

    it("pin 45: a foreign host never reaches the session, the database or the repository", async () => {
      for (const [pathName, body] of bodies) {
        const response = await call(pathName, body, { hostname: "other.example.test" });
        expect(response.status).toBe(404);
      }
      expect(identity.readSession).not.toHaveBeenCalled();
      expect(checkout).not.toHaveBeenCalled();
      expect(support.createRequest).not.toHaveBeenCalled();
      expect(support.listRequests).not.toHaveBeenCalled();
    });

    it.each(bodies)("%s answers 401 with no bearer token", async (pathName, body) => {
      const response = await call(pathName, body, { authorization: "" });
      expect(response.status).toBe(401);
      expect(await response.text()).toBe("");
      expect(identity.readSession).not.toHaveBeenCalled();
    });

    it.each(bodies)("%s answers 401 when the session is not found", async (pathName, body) => {
      identity.readSession.mockResolvedValue(null);
      const response = await call(pathName, body, { authorization: "Bearer expired" });
      expect(response.status).toBe(401);
      expect(await response.text()).toBe("");
    });

    it("pin 44: reads the session as a tenant session only, with no other kind named", async () => {
      await call(CREATE_PATH, createBody());
      expect(identity.readSession).toHaveBeenCalledTimes(1);
      expect(identity.readSession).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        KEY_ARN,
        {
          accessToken: TOKEN,
          now: FIXED_NOW,
        },
      );
    });

    it.each(bodies)("%s answers 403 when the community is not found", async (pathName, body) => {
      tenancy.findCommunityBySlug.mockResolvedValue(null);
      const response = await call(pathName, body);
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("");
      expect(support.createRequest).not.toHaveBeenCalled();
    });

    it.each(bodies)(
      "pin 50: %s answers 403 for a person who holds no grant here, and writes no audit row",
      async (pathName, body) => {
        access.holdsAnyGrant.mockResolvedValue(false);
        const response = await call(pathName, body);
        expect(response.status).toBe(403);
        expect(await response.text()).toBe("");
        expect(access.holdsAnyGrant).toHaveBeenCalledWith(expect.anything(), USER);
        expect(support.createRequest).not.toHaveBeenCalled();
        expect(support.listRequests).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
      },
    );

    it.each(bodies)(
      "pin 40: %s writes no audit row for a person who holds no grant",
      async (pathName, body) => {
        access.holdsAnyGrant.mockResolvedValue(false);
        const response = await call(pathName, body);
        expect(response.status).toBe(403);
        expect(db.appendAuditEvent).not.toHaveBeenCalled();
      },
    );

    it("answers 400 for a body that is not JSON or has the wrong media type, with no database work", async () => {
      const notJson = await call(CREATE_PATH, "{not json");
      expect(notJson.status).toBe(400);
      const wrongType = await call(CREATE_PATH, JSON.stringify(createBody()), {
        contentType: "text/plain",
      });
      expect(wrongType.status).toBe(400);
      expect(await wrongType.text()).toBe("");
      expect(checkout).not.toHaveBeenCalled();
    });
  });

  describe("request bodies", () => {
    it("pin 41: an extra userId, orgId, status or authorKind gives 400 and no database work", async () => {
      for (const extra of [
        { userId: OTHER_USER },
        { orgId: ORG },
        { status: "closed" },
        { authorKind: "operator" },
      ]) {
        const response = await call(CREATE_PATH, createBody(extra));
        expect(response.status).toBe(400);
        expect(await response.text()).toBe("");
        const listed = await call(LIST_PATH, { communitySlug: SLUG, ...extra });
        expect(listed.status).toBe(400);
      }
      const noSlug = createBody();
      delete noSlug.communitySlug;
      expect((await call(CREATE_PATH, noSlug)).status).toBe(400);
      expect(checkout).not.toHaveBeenCalled();
      expect(support.createRequest).not.toHaveBeenCalled();
    });

    it("pin 42: create with confirmedNoPersonalDetails missing, false or the string true gives 400 and no database work", async () => {
      const missing = createBody();
      delete missing.confirmedNoPersonalDetails;
      for (const body of [
        missing,
        createBody({ confirmedNoPersonalDetails: false }),
        createBody({ confirmedNoPersonalDetails: "true" }),
      ]) {
        const response = await call(CREATE_PATH, body);
        expect(response.status).toBe(400);
        expect(await response.text()).toBe("");
      }
      expect(checkout).not.toHaveBeenCalled();
      expect(identity.readSession).not.toHaveBeenCalled();
      expect(db.withAppTransaction).not.toHaveBeenCalled();
    });

    it("pin 22: a bad category, an over-length subject or message and an over-long cursor give 400", async () => {
      for (const body of [
        createBody({ category: "refund" }),
        createBody({ subject: "a".repeat(151) }),
        createBody({ message: "a".repeat(5001) }),
        createBody({ subject: "   " }),
      ]) {
        expect((await call(CREATE_PATH, body)).status).toBe(400);
      }
      expect(
        (await call(LIST_PATH, { communitySlug: SLUG, cursor: "a".repeat(1025) })).status,
      ).toBe(400);
      expect(support.createRequest).not.toHaveBeenCalled();
      const ok = await call(CREATE_PATH, createBody({ subject: "a".repeat(150) }));
      expect(ok.status).toBe(201);
    });

    it("a repository refusal of the text or the cursor answers 400", async () => {
      support.createRequest.mockRejectedValue(new SupportError("invalid_input"));
      const created = await call(CREATE_PATH, createBody());
      expect(created.status).toBe(400);
      expect(await created.text()).toBe("");
      support.listRequests.mockRejectedValue(new SupportError("invalid_input"));
      const listed = await call(LIST_PATH, { communitySlug: SLUG, cursor: "tampered" });
      expect(listed.status).toBe(400);
      expect(await listed.text()).toBe("");
    });
  });

  describe("create", () => {
    it("answers 201 with the id, reference, status and time, and hands the repository the session user and the clock", async () => {
      const response = await call(CREATE_PATH, createBody());
      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({
        id: SUPPORT_ID,
        reference: REFERENCE,
        status: "open",
        createdAt: FIXED_NOW.toISOString(),
      });
      expect(db.withAppTransaction).toHaveBeenCalledWith(
        expect.anything(),
        { orgId: ORG, communityId: COMMUNITY },
        expect.any(Function),
      );
      expect(support.createRequest).toHaveBeenCalledTimes(1);
      expect(support.createRequest).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          orgId: ORG,
          communityId: COMMUNITY,
          userId: USER,
          keyArn: KEY_ARN,
          now: FIXED_NOW,
        }),
        { category: "problem", subject: SUBJECT_SENTINEL, message: MESSAGE_SENTINEL },
      );
    });

    it("pin 60: sends the receipt once, after the commit, with exactly the keys reference and to", async () => {
      const order: string[] = [];
      db.withAppTransaction.mockImplementation(async (_sql, _scope, callback) => {
        const result = await callback({} as never);
        // The billing guard opens its own transaction first; only the create transaction counts here.
        if (support.createRequest.mock.calls.length > 0) {
          order.push("commit");
        }
        return result;
      });
      send.mockImplementation(async () => {
        order.push("send");
      });
      const response = await call(CREATE_PATH, createBody());
      expect(response.status).toBe(201);
      expect(send).toHaveBeenCalledTimes(1);
      const input = send.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(Object.keys(input).sort()).toEqual(["reference", "to"]);
      expect(input.reference).toBe(REFERENCE);
      expect(order).toEqual(["commit", "send"]);
    });

    it("pin 61: sends the receipt to the sender's own address, reading that one user only", async () => {
      await call(CREATE_PATH, createBody());
      expect(identity.readUserEmails).toHaveBeenCalledTimes(1);
      expect(identity.readUserEmails).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        KEY_ARN,
        [USER],
      );
      expect(send).toHaveBeenCalledWith({ to: SENDER_ADDRESS, reference: REFERENCE });
    });

    it("pin 62: no receipt is sent when the transaction fails, and the answer is a bare 500", async () => {
      db.withAppTransaction.mockImplementation(async (_sql, _scope, callback) => {
        const result = await callback({} as never);
        if (support.createRequest.mock.calls.length > 0) {
          throw new Error("commit failed: audit write refused");
        }
        return result;
      });
      const response = await call(CREATE_PATH, createBody());
      expect(response.status).toBe(500);
      expect(await response.text()).toBe("");
      expect(send).not.toHaveBeenCalled();
      expect(identity.readUserEmails).not.toHaveBeenCalled();
    });

    it("no receipt is sent when the repository refuses (rate limit) and the answer is 429 empty", async () => {
      support.createRequest.mockRejectedValue(new SupportError("rate_limited"));
      const response = await call(CREATE_PATH, createBody());
      expect(response.status).toBe(429);
      expect(await response.text()).toBe("");
      expect(send).not.toHaveBeenCalled();
    });

    it("pin 63: a mail failure still answers 201, and the log carries the kind only", async () => {
      class SesRefused extends Error {
        constructor() {
          super(`refused ${SENDER_ADDRESS} ${SUBJECT_SENTINEL}`);
          this.name = "SesRefused";
        }
      }
      send.mockRejectedValue(new SesRefused());
      const response = await call(CREATE_PATH, createBody());
      expect(response.status).toBe(201);
      expect((await response.json()) as { reference: string }).toMatchObject({
        reference: REFERENCE,
      });
      const failure = logCalls.find((entry) => entry.message === "support_receipt");
      expect(failure?.fields).toEqual({ outcome: "failed", errorClass: "SesRefused" });
      const logged = JSON.stringify(logCalls);
      expect(logged).not.toContain(SENDER_ADDRESS);
      expect(logged).not.toContain(SUBJECT_SENTINEL);
    });

    it("a sender whose address cannot be read still gets 201, with no mail and a kind-only log", async () => {
      identity.readUserEmails.mockResolvedValue(new Map());
      const response = await call(CREATE_PATH, createBody());
      expect(response.status).toBe(201);
      expect(send).not.toHaveBeenCalled();
      const failure = logCalls.find((entry) => entry.message === "support_receipt");
      expect(failure?.fields).toEqual({ outcome: "failed", errorClass: "NoAddress" });
    });

    it("an identity read that throws does not lose the request", async () => {
      identity.readUserEmails.mockRejectedValue(new Error(`boom ${SENDER_ADDRESS}`));
      const response = await call(CREATE_PATH, createBody());
      expect(response.status).toBe(201);
      expect(JSON.stringify(logCalls)).not.toContain(SENDER_ADDRESS);
    });
  });

  describe("list", () => {
    it("answers 200 with the sender's page as the repository returned it", async () => {
      const response = await call(LIST_PATH, { communitySlug: SLUG, cursor: "abc" });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        requests: [
          {
            id: SUPPORT_ID,
            reference: REFERENCE,
            category: "problem",
            subject: SUBJECT_SENTINEL,
            status: "open",
            createdAt: FIXED_NOW.toISOString(),
            updatedAt: FIXED_NOW.toISOString(),
          },
        ],
        nextCursor: null,
      });
      expect(support.listRequests).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ orgId: ORG, communityId: COMMUNITY, userId: USER }),
        { cursor: "abc" },
      );
      expect(send).not.toHaveBeenCalled();
    });

    it("passes no cursor when none is sent", async () => {
      await call(LIST_PATH, { communitySlug: SLUG });
      expect(support.listRequests).toHaveBeenCalledWith(expect.anything(), expect.anything(), {});
    });
  });

  describe("billing and suspension", () => {
    it("pin 54: create answers 402 empty in a read-only organisation, writes nothing and sends no mail", async () => {
      billing.assertWritable.mockRejectedValue(new BillingReadOnly("read_only"));
      const response = await call(CREATE_PATH, createBody());
      expect(response.status).toBe(402);
      expect(await response.text()).toBe("");
      expect(support.createRequest).not.toHaveBeenCalled();
      expect(db.withAppTransaction).toHaveBeenCalledTimes(1);
      expect(db.appendAuditEvent).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    });

    it("pin 55: create answers 423 with the existing code in a suspended community, and 402 when both apply", async () => {
      tenancy.isCommunitySuspended.mockResolvedValue(true);
      const suspended = await call(CREATE_PATH, createBody());
      expect(suspended.status).toBe(423);
      expect(await suspended.json()).toEqual({ error: "community_suspended" });
      expect(support.createRequest).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();

      billing.assertWritable.mockRejectedValue(new BillingReadOnly("read_only"));
      const both = await call(CREATE_PATH, createBody());
      expect(both.status).toBe(402);
      expect(await both.text()).toBe("");
    });

    it("pin 56: list still answers 200 when the organisation is read-only or the community suspended", async () => {
      billing.assertWritable.mockRejectedValue(new BillingReadOnly("read_only"));
      expect((await call(LIST_PATH, { communitySlug: SLUG })).status).toBe(200);
      billing.assertWritable.mockResolvedValue(undefined);
      tenancy.isCommunitySuspended.mockResolvedValue(true);
      expect((await call(LIST_PATH, { communitySlug: SLUG })).status).toBe(200);
      expect(support.listRequests).toHaveBeenCalledTimes(2);
    });
  });

  describe("answers", () => {
    it("pin 57: every answer carries Cache-Control private, no-store, errors included", async () => {
      const answers: Response[] = [];
      answers.push(await call(CREATE_PATH, createBody())); // 201
      answers.push(await call(LIST_PATH, { communitySlug: SLUG })); // 200
      answers.push(await call(CREATE_PATH, "not json")); // 400
      answers.push(await call(CREATE_PATH, createBody(), { authorization: "" })); // 401
      answers.push(await call(CREATE_PATH, createBody(), { hostname: "x.example.test" })); // 404
      answers.push(await call(CREATE_PATH, createBody(), { deps: makeDeps({ enabled: false }) })); // 404
      tenancy.findCommunityBySlug.mockResolvedValueOnce(null);
      answers.push(await call(LIST_PATH, { communitySlug: SLUG })); // 403
      access.holdsAnyGrant.mockResolvedValueOnce(false);
      answers.push(await call(LIST_PATH, { communitySlug: SLUG })); // 403
      billing.assertWritable.mockRejectedValueOnce(new BillingReadOnly("read_only"));
      answers.push(await call(CREATE_PATH, createBody())); // 402
      tenancy.isCommunitySuspended.mockResolvedValueOnce(true);
      answers.push(await call(CREATE_PATH, createBody())); // 423
      support.createRequest.mockRejectedValueOnce(new SupportError("rate_limited"));
      answers.push(await call(CREATE_PATH, createBody())); // 429
      support.listRequests.mockRejectedValueOnce(new Error("FATAL: connection terminated"));
      answers.push(await call(LIST_PATH, { communitySlug: SLUG })); // 500
      expect(answers.map((answer) => answer.status)).toEqual([
        201, 200, 400, 401, 404, 404, 403, 403, 402, 423, 429, 500,
      ]);
      for (const answer of answers) {
        expect(answer.headers.get("cache-control")).toBe("private, no-store");
      }
    });

    it("pin 58: each status carries its one body, and a forced throw gives 500 with an empty body", async () => {
      const cases: Array<{ status: number; body: string; run: () => Promise<Response> }> = [
        { status: 400, body: "", run: () => call(CREATE_PATH, "{") },
        {
          status: 401,
          body: "",
          run: () => call(CREATE_PATH, createBody(), { authorization: "" }),
        },
        {
          status: 402,
          body: "",
          run: async () => {
            billing.assertWritable.mockRejectedValueOnce(new BillingReadOnly("read_only"));
            return call(CREATE_PATH, createBody());
          },
        },
        {
          status: 403,
          body: "",
          run: async () => {
            // A read, so only the route's own check asks (the write guard asks once more).
            access.holdsAnyGrant.mockResolvedValueOnce(false);
            return call(LIST_PATH, { communitySlug: SLUG });
          },
        },
        {
          status: 404,
          body: "",
          run: () => call(CREATE_PATH, createBody(), { hostname: "foreign.example.test" }),
        },
        {
          status: 423,
          body: JSON.stringify({ error: "community_suspended" }),
          run: async () => {
            tenancy.isCommunitySuspended.mockResolvedValueOnce(true);
            return call(CREATE_PATH, createBody());
          },
        },
        {
          status: 429,
          body: "",
          run: async () => {
            support.createRequest.mockRejectedValueOnce(new SupportError("rate_limited"));
            return call(CREATE_PATH, createBody());
          },
        },
        {
          status: 500,
          body: "",
          run: async () => {
            support.createRequest.mockRejectedValueOnce(
              new Error(
                `FATAL: password authentication failed for user "app" at db.internal ${SUBJECT_SENTINEL}`,
              ),
            );
            return call(CREATE_PATH, createBody());
          },
        },
        {
          status: 500,
          body: "",
          run: async () => {
            identity.readSession.mockRejectedValueOnce(
              new Error("select * from identity.sessions"),
            );
            return call(LIST_PATH, { communitySlug: SLUG });
          },
        },
      ];
      for (const entry of cases) {
        const response = await entry.run();
        expect(response.status).toBe(entry.status);
        expect(await response.text()).toBe(entry.body);
      }
    });
  });

  describe("logs", () => {
    it("pin 59: a log spy sees no subject, message, address or name across both routes and the mail failure path", async () => {
      identity.readSession.mockResolvedValue({ userId: USER, name: NAME_SENTINEL });
      await call(CREATE_PATH, createBody());
      await call(LIST_PATH, { communitySlug: SLUG });
      send.mockRejectedValue(new Error(`refused ${SENDER_ADDRESS} ${NAME_SENTINEL}`));
      await call(CREATE_PATH, createBody());
      support.createRequest.mockRejectedValueOnce(
        new Error(`${SUBJECT_SENTINEL} ${MESSAGE_SENTINEL}`),
      );
      await call(CREATE_PATH, createBody());
      expect(logCalls.length).toBeGreaterThan(0);
      const logged = JSON.stringify(logCalls);
      for (const secret of [
        SUBJECT_SENTINEL,
        MESSAGE_SENTINEL,
        NAME_SENTINEL,
        SENDER_ADDRESS,
        OTHER_ADDRESS,
        SLUG,
        TOKEN,
      ]) {
        expect(logged).not.toContain(secret);
      }
      expect(logCalls[0]?.fields).toEqual({
        path: CREATE_PATH,
        status: 201,
        requestId: REQUEST_ID,
      });
    });

    it("pin 73: a query string on the URL never reaches a log", async () => {
      const query = `?subject=${SUBJECT_SENTINEL}&q=${MESSAGE_SENTINEL}`;
      await call(CREATE_PATH, createBody(), { query });
      await call(LIST_PATH, { communitySlug: SLUG }, { query });
      expect(logCalls.length).toBeGreaterThan(0);
      for (const entry of logCalls) {
        expect(entry.fields?.path).toMatch(/^\/v1\/support\/requests\/(create|list)$/);
      }
      const logged = JSON.stringify(logCalls);
      expect(logged).not.toContain(SUBJECT_SENTINEL);
      expect(logged).not.toContain(MESSAGE_SENTINEL);
      expect(logged).not.toContain("?");
    });
  });

  describe("the request body cap (amendment A1)", () => {
    const PORT = 18553;

    it("pin 74: a create body of a 5,000-code-point message of 4-byte characters goes through the real server and is accepted", async () => {
      const server = startServer({ env: envFor(PORT), routes: supportRoutes(makeDeps()) });
      try {
        if (!server.listening) {
          await new Promise<void>((resolve, reject) => {
            server.once("listening", () => resolve());
            server.once("error", reject);
          });
        }
        // Each code point is four bytes in UTF-8, so the message alone is 20,000 bytes.
        const message = "\u{1F600}".repeat(5000);
        const payload = JSON.stringify(createBody({ message }));
        const bytes = Buffer.byteLength(payload, "utf8");
        expect(bytes).toBeGreaterThan(4096);
        expect(bytes).toBeLessThan(32_768);

        const response = await fetch(`http://127.0.0.1:${PORT}${CREATE_PATH}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${TOKEN}`,
            "x-community-hub-hostname": API_HOSTNAME,
          },
          body: payload,
        });
        expect(response.status).toBe(201);
        expect(support.createRequest).toHaveBeenCalledTimes(1);
        const input = support.createRequest.mock.calls[0]?.[2] as { message: string };
        expect(Array.from(input.message)).toHaveLength(5000);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      }
    });
  });
});
