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
  getRequest: vi.fn(),
  addMessage: vi.fn(),
  closeRequest: vi.fn(),
}));

const db = vi.hoisted(() => ({
  withAppTransaction: vi.fn(),
  appendAuditEvent: vi.fn<(...args: unknown[]) => Promise<{ id: string; seq: string }>>(
    async () => ({
      id: "audit-1",
      seq: "1",
    }),
  ),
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
    getRequest: support.getRequest,
    addMessage: support.addMessage,
    closeRequest: support.closeRequest,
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
const MESSAGE_ID = "00000000-0000-4000-8000-0000000000b1";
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
const GET_PATH = "/v1/support/requests/get";
const REPLY_PATH = "/v1/support/requests/reply";
const CLOSE_PATH = "/v1/support/requests/close";
const REMOVE_PATH = "/v1/support/requests/remove-text";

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

function replyBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    communitySlug: SLUG,
    requestId: SUPPORT_ID,
    message: MESSAGE_SENTINEL,
    confirmedNoPersonalDetails: true,
    ...extra,
  };
}

function idBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { communitySlug: SLUG, requestId: SUPPORT_ID, ...extra };
}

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
    support.getRequest.mockResolvedValue({
      request: { ...summary(), subjectRemoved: null, closedAt: null },
      messages: [
        {
          id: MESSAGE_ID,
          author: "you",
          body: MESSAGE_SENTINEL,
          removed: null,
          createdAt: FIXED_NOW,
        },
      ],
    });
    support.addMessage.mockResolvedValue({ id: MESSAGE_ID, createdAt: FIXED_NOW });
    support.closeRequest.mockResolvedValue(undefined);
  });

  function noRepositoryCall(): void {
    for (const spy of [
      support.createRequest,
      support.listRequests,
      support.getRequest,
      support.addMessage,
      support.closeRequest,
    ]) {
      expect(spy).not.toHaveBeenCalled();
    }
  }

  describe("the route list", () => {
    it("pin 73: has only POST routes with no query string in the pattern, marked write for create, reply and close, read for list and get, and exempt for remove-text", () => {
      const routes = supportRoutes(makeDeps());
      expect(routes.map((item) => `${item.method} ${item.pattern}`)).toEqual([
        `POST ${CREATE_PATH}`,
        `POST ${LIST_PATH}`,
        `POST ${GET_PATH}`,
        `POST ${REPLY_PATH}`,
        `POST ${CLOSE_PATH}`,
        `POST ${REMOVE_PATH}`,
      ]);
      for (const item of routes) {
        expect(item.method).toBe("POST");
        expect(item.pattern).not.toContain("?");
        expect(item.surface).toBe("tenant");
      }
      expect(route(CREATE_PATH).billing).toBe("write");
      expect(route(LIST_PATH).billing).toBe("read");
      expect(route(GET_PATH).billing).toBe("read");
      expect(route(REPLY_PATH).billing).toBe("write");
      expect(route(CLOSE_PATH).billing).toBe("write");
      // A person can take their own text back in a read-only or suspended community.
      expect(route(REMOVE_PATH).billing).toBe("exempt");
    });

    it("pin 74: only the create and reply routes carry the support body cap", () => {
      const caps = supportRoutes(makeDeps()).map((item) => [item.pattern, item.largeBody]);
      expect(caps).toEqual([
        [CREATE_PATH, "support"],
        [LIST_PATH, undefined],
        [GET_PATH, undefined],
        [REPLY_PATH, "support"],
        [CLOSE_PATH, undefined],
        [REMOVE_PATH, undefined],
      ]);
    });
  });

  describe("the switch", () => {
    const off = () => makeDeps({ enabled: false });

    it("pin 46: with the setting off create and list answer 404 empty before any other work", async () => {
      for (const [pathName, body] of [
        [CREATE_PATH, createBody()],
        [LIST_PATH, { communitySlug: SLUG }],
        [GET_PATH, idBody()],
        [REPLY_PATH, replyBody()],
        [CLOSE_PATH, idBody()],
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
      noRepositoryCall();
      expect(send).not.toHaveBeenCalled();
    });

    it("pin 46: with the setting off get, reply and close answer 404 empty, on a bad body, with no session and on a foreign host, and do no work", async () => {
      for (const [pathName, body] of [
        [GET_PATH, idBody()],
        [REPLY_PATH, replyBody()],
        [CLOSE_PATH, idBody()],
      ] as const) {
        const ok = await call(pathName, body, { deps: off() });
        expect(ok.status).toBe(404);
        expect(await ok.text()).toBe("");
        expect(ok.headers.get("cache-control")).toBe("private, no-store");
        const bad = await call(pathName, "not json", { deps: off(), authorization: "" });
        expect(bad.status).toBe(404);
        const unconfirmed = await call(pathName, replyBody({ confirmedNoPersonalDetails: false }), {
          deps: off(),
        });
        expect(unconfirmed.status).toBe(404);
        const foreign = await call(pathName, body, { deps: off(), hostname: "x.example.test" });
        expect(foreign.status).toBe(404);
      }
      expect(checkout).not.toHaveBeenCalled();
      expect(identity.readSession).not.toHaveBeenCalled();
      expect(tenancy.findCommunityBySlug).not.toHaveBeenCalled();
      expect(db.withAppTransaction).not.toHaveBeenCalled();
      expect(db.appendAuditEvent).not.toHaveBeenCalled();
      noRepositoryCall();
      expect(identity.readUserEmails).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    });

    it("pin 48: with the setting on create answers 201 and list answers 200", async () => {
      const created = await call(CREATE_PATH, createBody());
      expect(created.status).toBe(201);
      const listed = await call(LIST_PATH, { communitySlug: SLUG });
      expect(listed.status).toBe(200);
    });

    it("pin 48: with the setting on get answers 200, reply 201 and close 204", async () => {
      expect((await call(GET_PATH, idBody())).status).toBe(200);
      expect((await call(REPLY_PATH, replyBody())).status).toBe(201);
      expect((await call(CLOSE_PATH, idBody())).status).toBe(204);
    });
  });

  describe("guards", () => {
    const bodies = [
      [CREATE_PATH, createBody()],
      [LIST_PATH, { communitySlug: SLUG }],
      [GET_PATH, idBody()],
      [REPLY_PATH, replyBody()],
      [CLOSE_PATH, idBody()],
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
      noRepositoryCall();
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
      noRepositoryCall();
    });

    it.each(bodies)(
      "pin 50: %s answers 403 for a person who holds no grant here, and writes no audit row",
      async (pathName, body) => {
        access.holdsAnyGrant.mockResolvedValue(false);
        const response = await call(pathName, body);
        expect(response.status).toBe(403);
        expect(await response.text()).toBe("");
        expect(access.holdsAnyGrant).toHaveBeenCalledWith(expect.anything(), USER);
        noRepositoryCall();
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

    it("pin 60: sends the receipt once, after the commit, with exactly the keys kind, reference and to", async () => {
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
      expect(Object.keys(input).sort()).toEqual(["kind", "reference", "to"]);
      expect(input.reference).toBe(REFERENCE);
      expect(input.kind).toBe("received");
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
      expect(send).toHaveBeenCalledWith({
        to: SENDER_ADDRESS,
        reference: REFERENCE,
        kind: "received",
      });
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

  describe("request bodies of get, reply and close", () => {
    it("pin 41: an extra key, no slug, no request id or an id that is not a uuid gives 400 and no database work", async () => {
      for (const pathName of [GET_PATH, REPLY_PATH, CLOSE_PATH]) {
        const base = pathName === REPLY_PATH ? replyBody : idBody;
        for (const extra of [
          { userId: OTHER_USER },
          { orgId: ORG },
          { status: "closed" },
          { authorKind: "operator" },
          { requestId: "not-a-uuid" },
          { requestId: undefined },
          { communitySlug: undefined },
        ]) {
          const response = await call(pathName, base(extra));
          expect(response.status).toBe(400);
          expect(await response.text()).toBe("");
        }
      }
      expect(checkout).not.toHaveBeenCalled();
      noRepositoryCall();
    });

    it("pin 42: reply with confirmedNoPersonalDetails missing, false or the string true gives 400 and no database work", async () => {
      const missing = replyBody();
      delete missing.confirmedNoPersonalDetails;
      for (const body of [
        missing,
        replyBody({ confirmedNoPersonalDetails: false }),
        replyBody({ confirmedNoPersonalDetails: "true" }),
        replyBody({ confirmedNoPersonalDetails: 1 }),
      ]) {
        const response = await call(REPLY_PATH, body);
        expect(response.status).toBe(400);
        expect(await response.text()).toBe("");
        expect(response.headers.get("cache-control")).toBe("private, no-store");
      }
      expect(checkout).not.toHaveBeenCalled();
      expect(identity.readSession).not.toHaveBeenCalled();
      expect(db.withAppTransaction).not.toHaveBeenCalled();
      noRepositoryCall();
    });

    it("pin 22: a reply message of 5,001 code points or only spaces gives 400, and 5,000 is accepted", async () => {
      for (const message of ["a".repeat(5001), "   ", ""]) {
        expect((await call(REPLY_PATH, replyBody({ message }))).status).toBe(400);
      }
      expect(support.addMessage).not.toHaveBeenCalled();
      expect((await call(REPLY_PATH, replyBody({ message: "a".repeat(5000) }))).status).toBe(201);
    });
  });

  describe("get", () => {
    it("answers 200 with the request and the thread, asking the repository for the session user's own request", async () => {
      const response = await call(GET_PATH, idBody());
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.json()).toEqual({
        request: {
          id: SUPPORT_ID,
          reference: REFERENCE,
          category: "problem",
          subject: SUBJECT_SENTINEL,
          status: "open",
          createdAt: FIXED_NOW.toISOString(),
          updatedAt: FIXED_NOW.toISOString(),
          closedAt: null,
          subjectRemoved: null,
        },
        messages: [
          {
            id: MESSAGE_ID,
            author: "you",
            body: MESSAGE_SENTINEL,
            removed: null,
            createdAt: FIXED_NOW.toISOString(),
          },
        ],
      });
      expect(db.withAppTransaction).toHaveBeenLastCalledWith(
        expect.anything(),
        { orgId: ORG, communityId: COMMUNITY },
        expect.any(Function),
      );
      expect(support.getRequest).toHaveBeenCalledTimes(1);
      expect(support.getRequest).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          orgId: ORG,
          communityId: COMMUNITY,
          userId: USER,
          now: FIXED_NOW,
        }),
        { requestId: SUPPORT_ID },
      );
      expect(send).not.toHaveBeenCalled();
    });

    it("maps removed text and a support answer, with no user id anywhere", async () => {
      support.getRequest.mockResolvedValue({
        request: {
          ...summary(),
          subject: null,
          subjectRemoved: { by: "staff", at: FIXED_NOW },
          status: "answered",
          closedAt: null,
        },
        messages: [
          {
            id: MESSAGE_ID,
            author: "you",
            body: null,
            removed: { by: "support", at: FIXED_NOW },
            createdAt: FIXED_NOW,
          },
          { id: SUPPORT_ID, author: "support", body: "Hello", removed: null, createdAt: FIXED_NOW },
        ],
      });
      const answer = (await (await call(GET_PATH, idBody())).json()) as {
        request: Record<string, unknown>;
        messages: Record<string, unknown>[];
      };
      expect(answer.request).toMatchObject({
        subject: null,
        status: "answered",
        subjectRemoved: { by: "you", at: FIXED_NOW.toISOString() },
      });
      expect(answer.messages.map((m) => [m.author, m.body, m.removed])).toEqual([
        ["you", null, { by: "support", at: FIXED_NOW.toISOString() }],
        ["support", "Hello", null],
      ]);
      expect(JSON.stringify(answer)).not.toMatch(/user/i);
    });

    it("answers the closed time of a closed request", async () => {
      support.getRequest.mockResolvedValue({
        request: { ...summary(), subjectRemoved: null, status: "closed", closedAt: FIXED_NOW },
        messages: [],
      });
      const response = await call(GET_PATH, idBody());
      const answer = (await response.json()) as {
        request: { status: string; closedAt: string | null };
      };
      expect(answer.request.status).toBe("closed");
      expect(answer.request.closedAt).toBe(FIXED_NOW.toISOString());
    });
  });

  describe("reply", () => {
    it("pin 35: answers 201 with the message id and time, and hands the repository the session user and the clock", async () => {
      const response = await call(REPLY_PATH, replyBody());
      expect(response.status).toBe(201);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.json()).toEqual({ id: MESSAGE_ID, createdAt: FIXED_NOW.toISOString() });
      expect(support.addMessage).toHaveBeenCalledTimes(1);
      expect(support.addMessage).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          orgId: ORG,
          communityId: COMMUNITY,
          userId: USER,
          now: FIXED_NOW,
        }),
        { requestId: SUPPORT_ID, message: MESSAGE_SENTINEL },
      );
    });

    it("pin 35: a reply on a closed request answers 409 with the code request_closed and nothing else", async () => {
      support.addMessage.mockRejectedValue(new SupportError("request_closed"));
      const response = await call(REPLY_PATH, replyBody());
      expect(response.status).toBe(409);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.text()).toBe(JSON.stringify({ code: "request_closed" }));
    });

    it("answers 429 with an empty body at the follow-up limit", async () => {
      support.addMessage.mockRejectedValue(new SupportError("rate_limited"));
      const response = await call(REPLY_PATH, replyBody());
      expect(response.status).toBe(429);
      expect(await response.text()).toBe("");
    });

    it("pin 64: sends no mail on a reply or a close, and never reads the sender's address", async () => {
      expect((await call(REPLY_PATH, replyBody())).status).toBe(201);
      expect((await call(CLOSE_PATH, idBody())).status).toBe(204);
      expect(send).not.toHaveBeenCalled();
      expect(identity.readUserEmails).not.toHaveBeenCalled();
    });
  });

  describe("close", () => {
    it("pin 36: answers 204 with an empty body, and 204 again when the repository finds it already closed", async () => {
      const first = await call(CLOSE_PATH, idBody());
      expect(first.status).toBe(204);
      expect(await first.text()).toBe("");
      expect(first.headers.get("cache-control")).toBe("private, no-store");
      const second = await call(CLOSE_PATH, idBody());
      expect(second.status).toBe(204);
      expect(support.closeRequest).toHaveBeenCalledTimes(2);
      expect(support.closeRequest).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          orgId: ORG,
          communityId: COMMUNITY,
          userId: USER,
          now: FIXED_NOW,
        }),
        { requestId: SUPPORT_ID },
      );
    });
  });

  describe("not found", () => {
    const routes = [
      [GET_PATH, idBody, () => support.getRequest],
      [REPLY_PATH, replyBody, () => support.addMessage],
      [CLOSE_PATH, idBody, () => support.closeRequest],
    ] as const;

    it.each(routes)(
      "pin 53: %s answers 404 with an empty body and the no-store header when the repository says not found",
      async (pathName, body, repository) => {
        repository().mockRejectedValue(new SupportError("not_found"));
        const response = await call(pathName, body());
        expect(response.status).toBe(404);
        expect(await response.text()).toBe("");
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(send).not.toHaveBeenCalled();
      },
    );

    it.each(routes)(
      "pin 38: %s lets the transaction commit when the repository refuses with not found, so a denial row it wrote is kept",
      async (pathName, body, repository) => {
        const outcome: string[] = [];
        db.withAppTransaction.mockImplementation(async (_sql, _scope, callback) => {
          try {
            const result = await callback({} as never);
            outcome.push("commit");
            return result;
          } catch (error) {
            outcome.push("rollback");
            throw error;
          }
        });
        repository().mockImplementation(async () => {
          // What the repository does for a colleague's request: a denial row, then not found.
          await db.appendAuditEvent({} as never, { action: "support.permission.denied" });
          throw new SupportError("not_found");
        });
        const response = await call(pathName, body());
        expect(response.status).toBe(404);
        expect(await response.text()).toBe("");
        // The billing guard's own transaction commits first on a write; the support one is the last.
        expect(outcome[outcome.length - 1]).toBe("commit");
        expect(outcome).not.toContain("rollback");
        expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
      },
    );

    it.each(routes)(
      "%s rolls back and answers 500 for anything that is not a not-found refusal",
      async (pathName, body, repository) => {
        const outcome: string[] = [];
        db.withAppTransaction.mockImplementation(async (_sql, _scope, callback) => {
          try {
            const result = await callback({} as never);
            outcome.push("commit");
            return result;
          } catch (error) {
            outcome.push("rollback");
            throw error;
          }
        });
        repository().mockRejectedValue(new Error("FATAL: connection terminated db.internal"));
        const response = await call(pathName, body());
        expect(response.status).toBe(500);
        expect(await response.text()).toBe("");
        expect(outcome[outcome.length - 1]).toBe("rollback");
      },
    );

    it.each(routes)(
      "pin 40: %s writes no audit row of its own for a person who holds no grant",
      async (pathName, body, repository) => {
        access.holdsAnyGrant.mockResolvedValue(false);
        const response = await call(pathName, body());
        expect(response.status).toBe(403);
        expect(await response.text()).toBe("");
        expect(db.appendAuditEvent).not.toHaveBeenCalled();
        expect(repository()).not.toHaveBeenCalled();
      },
    );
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

    it("pin 54: reply and close answer 402 empty in a read-only organisation, write nothing and send no mail", async () => {
      billing.assertWritable.mockRejectedValue(new BillingReadOnly("read_only"));
      for (const [pathName, body] of [
        [REPLY_PATH, replyBody()],
        [CLOSE_PATH, idBody()],
      ] as const) {
        const response = await call(pathName, body);
        expect(response.status).toBe(402);
        expect(await response.text()).toBe("");
        expect(response.headers.get("cache-control")).toBe("private, no-store");
      }
      noRepositoryCall();
      expect(db.appendAuditEvent).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    });

    it("pin 55: reply and close answer 423 with the existing code in a suspended community, and 402 when both apply", async () => {
      tenancy.isCommunitySuspended.mockResolvedValue(true);
      for (const [pathName, body] of [
        [REPLY_PATH, replyBody()],
        [CLOSE_PATH, idBody()],
      ] as const) {
        const suspended = await call(pathName, body);
        expect(suspended.status).toBe(423);
        expect(await suspended.json()).toEqual({ error: "community_suspended" });
        expect(suspended.headers.get("cache-control")).toBe("private, no-store");
      }
      noRepositoryCall();

      billing.assertWritable.mockRejectedValue(new BillingReadOnly("read_only"));
      for (const [pathName, body] of [
        [REPLY_PATH, replyBody()],
        [CLOSE_PATH, idBody()],
      ] as const) {
        const both = await call(pathName, body);
        expect(both.status).toBe(402);
        expect(await both.text()).toBe("");
      }
      noRepositoryCall();
    });

    it("pin 56: get still answers 200 when the organisation is read-only or the community suspended", async () => {
      billing.assertWritable.mockRejectedValue(new BillingReadOnly("read_only"));
      expect((await call(GET_PATH, idBody())).status).toBe(200);
      billing.assertWritable.mockResolvedValue(undefined);
      tenancy.isCommunitySuspended.mockResolvedValue(true);
      expect((await call(GET_PATH, idBody())).status).toBe(200);
      expect(support.getRequest).toHaveBeenCalledTimes(2);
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
      answers.push(await call(GET_PATH, idBody())); // 200
      answers.push(await call(REPLY_PATH, replyBody())); // 201
      answers.push(await call(CLOSE_PATH, idBody())); // 204
      support.getRequest.mockRejectedValueOnce(new SupportError("not_found"));
      answers.push(await call(GET_PATH, idBody())); // 404
      support.addMessage.mockRejectedValueOnce(new SupportError("request_closed"));
      answers.push(await call(REPLY_PATH, replyBody())); // 409
      support.addMessage.mockRejectedValueOnce(new SupportError("rate_limited"));
      answers.push(await call(REPLY_PATH, replyBody())); // 429
      support.closeRequest.mockRejectedValueOnce(new Error("select * from app.support_requests"));
      answers.push(await call(CLOSE_PATH, idBody())); // 500
      answers.push(await call(REPLY_PATH, replyBody({ confirmedNoPersonalDetails: false }))); // 400
      answers.push(await call(CLOSE_PATH, idBody(), { authorization: "" })); // 401
      expect(answers.map((answer) => answer.status)).toEqual([
        201, 200, 400, 401, 404, 404, 403, 403, 402, 423, 429, 500, 200, 201, 204, 404, 409, 429,
        500, 400, 401,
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
      cases.push(
        {
          status: 409,
          body: JSON.stringify({ code: "request_closed" }),
          run: async () => {
            support.addMessage.mockRejectedValueOnce(new SupportError("request_closed"));
            return call(REPLY_PATH, replyBody());
          },
        },
        {
          status: 404,
          body: "",
          run: async () => {
            support.closeRequest.mockRejectedValueOnce(new SupportError("not_found"));
            return call(CLOSE_PATH, idBody());
          },
        },
        {
          status: 204,
          body: "",
          run: () => call(CLOSE_PATH, idBody()),
        },
        {
          status: 500,
          body: "",
          run: async () => {
            support.getRequest.mockRejectedValueOnce(
              new Error(`FATAL: relation app.support_requests ${SUBJECT_SENTINEL}`),
            );
            return call(GET_PATH, idBody());
          },
        },
        {
          status: 500,
          body: "",
          run: async () => {
            support.addMessage.mockRejectedValueOnce(new Error(MESSAGE_SENTINEL));
            return call(REPLY_PATH, replyBody());
          },
        },
      );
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

    it("pin 59: a log spy sees no subject, message, address or name across get, reply and close, including the refusals", async () => {
      identity.readSession.mockResolvedValue({ userId: USER, name: NAME_SENTINEL });
      await call(GET_PATH, idBody());
      await call(REPLY_PATH, replyBody());
      await call(CLOSE_PATH, idBody());
      support.getRequest.mockRejectedValueOnce(new SupportError("not_found"));
      await call(GET_PATH, idBody());
      support.addMessage.mockRejectedValueOnce(new SupportError("request_closed"));
      await call(REPLY_PATH, replyBody());
      support.addMessage.mockRejectedValueOnce(
        new Error(`${SUBJECT_SENTINEL} ${MESSAGE_SENTINEL} ${SENDER_ADDRESS}`),
      );
      await call(REPLY_PATH, replyBody());
      support.closeRequest.mockRejectedValueOnce(new Error(`${NAME_SENTINEL}`));
      await call(CLOSE_PATH, idBody());
      expect(logCalls.length).toBe(7);
      const logged = JSON.stringify(logCalls);
      for (const secret of [
        SUBJECT_SENTINEL,
        MESSAGE_SENTINEL,
        NAME_SENTINEL,
        SENDER_ADDRESS,
        OTHER_ADDRESS,
        SLUG,
        TOKEN,
        SUPPORT_ID,
      ]) {
        expect(logged).not.toContain(secret);
      }
      expect(logCalls.map((entry) => entry.fields?.status)).toEqual([
        200, 201, 204, 404, 409, 500, 500,
      ]);
    });

    it("pin 73: a query string on the URL never reaches a log", async () => {
      const query = `?subject=${SUBJECT_SENTINEL}&q=${MESSAGE_SENTINEL}`;
      await call(CREATE_PATH, createBody(), { query });
      await call(LIST_PATH, { communitySlug: SLUG }, { query });
      expect(logCalls.length).toBeGreaterThan(0);
      await call(GET_PATH, idBody(), { query });
      await call(REPLY_PATH, replyBody(), { query });
      await call(CLOSE_PATH, idBody(), { query });
      for (const entry of logCalls) {
        expect(entry.fields?.path).toMatch(
          /^\/v1\/support\/requests\/(create|list|get|reply|close|remove-text)$/,
        );
      }
      const logged = JSON.stringify(logCalls);
      expect(logged).not.toContain(SUBJECT_SENTINEL);
      expect(logged).not.toContain(MESSAGE_SENTINEL);
      expect(logged).not.toContain("?");
    });
  });

  describe("the request body cap (amendment A1)", () => {
    const PORT = 18553;

    it("pin 74: a reply body of a 5,000-code-point message of 4-byte characters goes through the real server and is accepted", async () => {
      const server = startServer({ env: envFor(PORT + 1), routes: supportRoutes(makeDeps()) });
      try {
        if (!server.listening) {
          await new Promise<void>((resolve, reject) => {
            server.once("listening", () => resolve());
            server.once("error", reject);
          });
        }
        const message = "\u{1F600}".repeat(5000);
        const payload = JSON.stringify(replyBody({ message }));
        const bytes = Buffer.byteLength(payload, "utf8");
        expect(bytes).toBeGreaterThan(4096);
        expect(bytes).toBeLessThan(32_768);

        const response = await fetch(`http://127.0.0.1:${PORT + 1}${REPLY_PATH}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${TOKEN}`,
            "x-community-hub-hostname": API_HOSTNAME,
          },
          body: payload,
        });
        expect(response.status).toBe(201);
        expect(support.addMessage).toHaveBeenCalledTimes(1);
        const input = support.addMessage.mock.calls[0]?.[2] as { message: string };
        expect(Array.from(input.message)).toHaveLength(5000);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      }
    });

    it("pin 75: a reply body over 32 KiB answers 413 with an empty body and never reaches the handler", async () => {
      const server = startServer({ env: envFor(PORT + 2), routes: supportRoutes(makeDeps()) });
      try {
        if (!server.listening) {
          await new Promise<void>((resolve, reject) => {
            server.once("listening", () => resolve());
            server.once("error", reject);
          });
        }
        const response = await fetch(`http://127.0.0.1:${PORT + 2}${REPLY_PATH}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${TOKEN}`,
            "x-community-hub-hostname": API_HOSTNAME,
          },
          body: "a".repeat(32_769),
        });
        expect(response.status).toBe(413);
        expect(await response.text()).toBe("");
        expect(support.addMessage).not.toHaveBeenCalled();
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      }
    });

    it("pin 76: get and close keep the 4 KiB cap and answer 400 over it", async () => {
      const server = startServer({ env: envFor(PORT + 3), routes: supportRoutes(makeDeps()) });
      try {
        if (!server.listening) {
          await new Promise<void>((resolve, reject) => {
            server.once("listening", () => resolve());
            server.once("error", reject);
          });
        }
        for (const pathName of [GET_PATH, CLOSE_PATH]) {
          const response = await fetch(`http://127.0.0.1:${PORT + 3}${pathName}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${TOKEN}`,
              "x-community-hub-hostname": API_HOSTNAME,
            },
            body: "a".repeat(4097),
          });
          expect(response.status).toBe(400);
          expect(await response.text()).toBe("");
        }
        expect(support.getRequest).not.toHaveBeenCalled();
        expect(support.closeRequest).not.toHaveBeenCalled();
        // The server refused the body itself: the route's handler never ran, so it logged nothing.
        expect(logCalls).toEqual([]);
        expect(identity.readSession).not.toHaveBeenCalled();
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      }
    });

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
