import util from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BillingReadOnly } from "@community-hub/billing";
import {
  acceptInvitationResponse,
  accessErrorBody,
  createInvitationResponse,
  listInvitationsResponse,
  resendInvitationResponse,
} from "@community-hub/contracts/access";
import { withRequest } from "@community-hub/kernel";

const identity = vi.hoisted(() => ({
  readSession: vi.fn(),
  readUserEmails: vi.fn(),
  findUserByEmail: vi.fn(),
  findOrCreateUserByEmail: vi.fn(),
  createInvitationEmail: vi.fn(),
  refreshInvitationEmail: vi.fn(),
  closeInvitationEmail: vi.fn(),
  openInvitationEmails: vi.fn(),
  proveInvitationCode: vi.fn(),
  sweepInvitationEmails: vi.fn(),
}));

const tenancy = vi.hoisted(() => ({
  findCommunityBySlug: vi.fn(),
  findCommunityById: vi.fn(),
  isCommunitySuspended: vi.fn(),
}));

const billing = vi.hoisted(() => ({
  assertWritable: vi.fn(),
}));

const access = vi.hoisted(() => {
  class AccessError extends Error {
    readonly code: string;
    constructor(code: string) {
      super(code);
      this.name = "AccessError";
      this.code = code;
    }
  }
  return {
    AccessError,
    createInvitation: vi.fn(),
    listInvitations: vi.fn(),
    resendInvitation: vi.fn(),
    revokeInvitation: vi.fn(),
    proveInvitation: vi.fn(),
    acceptInvitation: vi.fn(),
    deleteInvitationAfterMailFailure: vi.fn(),
    voidInvitationAfterMailFailure: vi.fn(),
    holdsPermission: vi.fn(),
    holdsAnyGrant: vi.fn(),
  };
});

let txLog: { committed: boolean; rolledBack: boolean }[] = [];
const lastTx = () => txLog[txLog.length - 1] ?? { committed: false, rolledBack: false };

const db = vi.hoisted(() => ({
  withAppTransaction: vi.fn(),
  newId: vi.fn(() => "00000000-0000-4000-8000-000000000099"),
  appendAuditEvent: vi.fn(async () => undefined),
}));

vi.mock("@community-hub/identity", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/identity")>("@community-hub/identity");
  const replacements: Record<string, unknown> = {
    readSession: identity.readSession,
    readUserEmails: identity.readUserEmails,
    findUserByEmail: identity.findUserByEmail,
    findOrCreateUserByEmail: identity.findOrCreateUserByEmail,
    createInvitationEmail: identity.createInvitationEmail,
    refreshInvitationEmail: identity.refreshInvitationEmail,
    closeInvitationEmail: identity.closeInvitationEmail,
    openInvitationEmails: identity.openInvitationEmails,
    proveInvitationCode: identity.proveInvitationCode,
    sweepInvitationEmails: identity.sweepInvitationEmails,
  };
  const wrapped: Record<string, unknown> = {};
  for (const key of Object.keys(actual)) {
    const value = actual[key as keyof typeof actual];
    if (Object.prototype.hasOwnProperty.call(replacements, key)) {
      wrapped[key] = replacements[key];
      continue;
    }
    if (
      typeof value === "function" &&
      !/^\s*class\b/.test(Function.prototype.toString.call(value))
    ) {
      const fn = value as (...args: unknown[]) => unknown;
      wrapped[key] = vi.fn((...args: unknown[]) => fn(...args));
      continue;
    }
    wrapped[key] = value;
  }
  return wrapped;
});

vi.mock("@community-hub/tenancy", () => tenancy);

vi.mock("@community-hub/billing", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/billing")>("@community-hub/billing");
  return { ...actual, assertWritable: billing.assertWritable };
});

vi.mock("@community-hub/access", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/access")>("@community-hub/access");
  return {
    ...actual,
    AccessError: access.AccessError,
    createInvitation: access.createInvitation,
    listInvitations: access.listInvitations,
    resendInvitation: access.resendInvitation,
    revokeInvitation: access.revokeInvitation,
    proveInvitation: access.proveInvitation,
    acceptInvitation: access.acceptInvitation,
    deleteInvitationAfterMailFailure: access.deleteInvitationAfterMailFailure,
    voidInvitationAfterMailFailure: access.voidInvitationAfterMailFailure,
    holdsPermission: access.holdsPermission,
    holdsAnyGrant: access.holdsAnyGrant,
  };
});

vi.mock("@community-hub/db", async () => {
  const actual = await vi.importActual<typeof import("@community-hub/db")>("@community-hub/db");
  return {
    ...actual,
    withAppTransaction: db.withAppTransaction,
    newId: db.newId,
    appendAuditEvent: db.appendAuditEvent,
  };
});

import {
  buildInvitationToken,
  rejectingInvitationMail,
  type InvitationMail,
} from "@community-hub/access";
import * as identityModule from "@community-hub/identity";
import { invitationRoutes, type InvitationRouteDeps } from "./invitation-routes.js";

const CREATE_IDENTITY_ALLOW_LIST = [
  "readSession",
  "sweepInvitationEmails",
  "createInvitationEmail",
  // Pure: it only groups the code for showing.
  "formatSetupCode",
] as const;

function calledIdentityExports(): string[] {
  const names: string[] = [];
  for (const [name, value] of Object.entries(identityModule)) {
    if (vi.isMockFunction(value) && value.mock.calls.length > 0) {
      names.push(name);
    }
  }
  return names;
}

function clearIdentityExportCalls(): void {
  for (const value of Object.values(identityModule)) {
    if (vi.isMockFunction(value)) {
      value.mockClear();
    }
  }
}

function expectCreateIdentityAllowList(): void {
  const called = calledIdentityExports();
  for (const name of called) {
    expect(CREATE_IDENTITY_ALLOW_LIST).toContain(name);
  }
  expect(called).toContain("readSession");
  expect(called).toContain("createInvitationEmail");
}

const API_HOSTNAME = "api.example.test";
const ADMIN_ORIGIN = "https://admin.example.test";
const TOKEN = "secret-access-token";
const USER = "00000000-0000-4000-8000-000000000002";
const ORG = "00000000-0000-4000-8000-000000000010";
const COMMUNITY = "00000000-0000-4000-8000-000000000011";
const INVITATION_ID = "00000000-0000-4000-8000-000000000099";
const PERSON_ID = "00000000-0000-4000-8000-000000000012";
const REQUEST_ID = "66666666-6666-4666-8666-666666666666";

const SAMPLE_CODE = "A".repeat(16);
const SHOWN_CODE = ["AAAA", "AAAA", "AAAA", "AAAA"].join("-");

const validSampleToken = buildInvitationToken({
  orgId: ORG,
  communityId: COMMUNITY,
  invitationId: INVITATION_ID,
}).token;

const forgedToken = buildInvitationToken({
  orgId: "00000000-0000-4000-8000-0000000000a1",
  communityId: "00000000-0000-4000-8000-0000000000a2",
  invitationId: "00000000-0000-4000-8000-0000000000a3",
}).token;

function request(
  path: string,
  hostname: string,
  body: unknown,
  authHeader?: string,
  method = "POST",
): Request {
  const headers = new Headers({
    "x-community-hub-hostname": hostname,
    "content-type": "application/json",
  });
  if (authHeader !== undefined) {
    headers.set("authorization", authHeader);
  }
  const init: RequestInit = {
    method,
    headers,
  };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }
  return new Request(`https://${hostname}${path}`, init);
}

describe("invitation routes", () => {
  let mail: InvitationMail;
  let logCalls: { message: string; fields?: Record<string, unknown> }[];

  function makeDeps(overrides?: Partial<InvitationRouteDeps>): InvitationRouteDeps {
    return {
      checkout: (_role, run) => run({} as never),
      kms: {} as never,
      keyArn: "arn:aws:kms:ap-southeast-2:123456789012:key/mrk-example",
      now: () => new Date("2026-11-15T00:00:00.000Z"),
      apiHostname: API_HOSTNAME,
      adminOrigin: ADMIN_ORIGIN,
      mail,
      log: (message, fields) => {
        logCalls.push({ message, fields });
      },
      guardLog: () => undefined,
      ...overrides,
    };
  }

  function route(path: string, depsOverride?: InvitationRouteDeps) {
    const list = invitationRoutes(depsOverride ?? makeDeps());
    const found = list.find((r) => r.pattern === path);
    if (!found) {
      throw new Error(`Route ${path} not registered`);
    }
    return {
      ...found,
      handle: async (
        request: Request,
        context: Record<string, unknown> = { billing: found.billing, pattern: found.pattern },
      ): Promise<Response> =>
        found.handle(request, {
          billing: (context.billing as "write" | "read" | "exempt") ?? found.billing,
          pattern: (context.pattern as string) ?? found.pattern,
        }),
    };
  }

  async function postInvitation(
    path: string,
    body: unknown,
    depsOverride?: InvitationRouteDeps,
  ): Promise<Response> {
    return withRequest({ requestId: REQUEST_ID }, () =>
      route(path, depsOverride).handle(request(path, API_HOSTNAME, body, `Bearer ${TOKEN}`)),
    );
  }

  function expectOneDenial(purpose: string): void {
    expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
    expect(db.appendAuditEvent).toHaveBeenCalledWith(expect.anything(), {
      actorKind: "user",
      actorId: USER,
      action: "access.permission.denied",
      purpose,
      targetIds: [USER],
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    logCalls = [];
    txLog = [];

    mail = {
      send: vi.fn(async () => undefined),
    };

    db.withAppTransaction.mockImplementation(async (_sql, _scope, callback) => {
      const record = { committed: false, rolledBack: false };
      txLog.push(record);
      try {
        const result = await callback({} as never);
        record.committed = true;
        return result;
      } catch (err) {
        record.rolledBack = true;
        throw err;
      }
    });

    identity.readSession.mockResolvedValue({ userId: USER });
    identity.createInvitationEmail.mockResolvedValue({ ok: true, code: SAMPLE_CODE });
    identity.refreshInvitationEmail.mockResolvedValue("A".repeat(16));
    identity.closeInvitationEmail.mockResolvedValue(undefined);
    identity.openInvitationEmails.mockResolvedValue(
      new Map([[INVITATION_ID, "invitee@example.test"]]),
    );
    identity.proveInvitationCode.mockResolvedValue("ok");
    identity.sweepInvitationEmails.mockResolvedValue({ erased: 0, deleted: 0 });

    tenancy.findCommunityBySlug.mockResolvedValue({
      id: COMMUNITY,
      organisationId: ORG,
      slug: "parish",
      region: "au",
    });
    tenancy.findCommunityById.mockResolvedValue({
      id: COMMUNITY,
      organisationId: ORG,
      slug: "parish",
    });

    billing.assertWritable.mockResolvedValue(undefined);
    tenancy.isCommunitySuspended.mockResolvedValue(false);

    access.holdsAnyGrant.mockResolvedValue(true);
    access.holdsPermission.mockResolvedValue(true);
    access.createInvitation.mockImplementation(async (_tx, addresses, input) => {
      await addresses.create({
        communityId: COMMUNITY,
        invitationId: input.invitationId,
        email: input.address,
        now: input.now,
      });
      return {
        invitationId: input.invitationId,
        token: validSampleToken,
        expiresAt: new Date("2026-11-22T00:00:00.000Z"),
        code: SAMPLE_CODE,
      };
    });
    access.listInvitations.mockResolvedValue([
      {
        id: INVITATION_ID,
        email: "invitee@example.test",
        roleKey: "staff",
        customRoleId: null,
        linksContact: false,
        expiresAt: new Date("2026-11-22T00:00:00.000Z"),
        canResend: true,
      },
    ]);
    access.resendInvitation.mockResolvedValue({
      token: validSampleToken,
      expiresAt: new Date("2026-11-22T00:00:00.000Z"),
      code: SAMPLE_CODE,
    });
    access.revokeInvitation.mockResolvedValue(undefined);
    access.proveInvitation.mockResolvedValue("ok");
    access.acceptInvitation.mockResolvedValue({
      invitationId: INVITATION_ID,
      communityId: COMMUNITY,
    });
    access.deleteInvitationAfterMailFailure.mockResolvedValue(undefined);
    access.voidInvitationAfterMailFailure.mockResolvedValue(undefined);
  });

  describe("Security Pins", () => {
    it("pin 39: create never reads identity.users, only readSession, sweepInvitationEmails, and createInvitationEmail", async () => {
      const resWithAccount = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/create").handle(
          request(
            "/v1/access/invitations/create",
            API_HOSTNAME,
            { communitySlug: "parish", email: "has-account@example.test", roleKey: "staff" },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/create",
            surface: "tenant",
            billing: "write",
          },
        ),
      );
      expect(resWithAccount.status).toBe(201);
      const dataWithAccount = createInvitationResponse.parse(await resWithAccount.json());
      expectCreateIdentityAllowList();
      clearIdentityExportCalls();

      const resWithoutAccount = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/create").handle(
          request(
            "/v1/access/invitations/create",
            API_HOSTNAME,
            { communitySlug: "parish", email: "no-account@example.test", roleKey: "staff" },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/create",
            surface: "tenant",
            billing: "write",
          },
        ),
      );
      expect(resWithoutAccount.status).toBe(201);
      const dataWithoutAccount = createInvitationResponse.parse(await resWithoutAccount.json());

      expect(Object.keys(dataWithAccount)).toEqual(Object.keys(dataWithoutAccount));
      expectCreateIdentityAllowList();
    });

    it("pin 40 (a): accept proves the token before findCommunityById", async () => {
      access.proveInvitation.mockResolvedValueOnce("invalid");
      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/invitations/accept").handle(
          request(
            "/v1/invitations/accept",
            API_HOSTNAME,
            { token: forgedToken, code: SAMPLE_CODE },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/invitations/accept",
            surface: "tenant",
            billing: "exempt",
          },
        ),
      );
      expect(res.status).toBe(404);
      expect(accessErrorBody.parse(await res.json())).toEqual({ error: "invitation_invalid" });
      expect(access.proveInvitation).toHaveBeenCalledTimes(1);
      expect(tenancy.findCommunityById).not.toHaveBeenCalled();
      expect(billing.assertWritable).not.toHaveBeenCalled();
      expect(access.acceptInvitation).not.toHaveBeenCalled();
    });

    it("pin 40 (b): accept proves the token before assertWritable", async () => {
      access.proveInvitation.mockResolvedValueOnce("invalid");
      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/invitations/accept").handle(
          request(
            "/v1/invitations/accept",
            API_HOSTNAME,
            { token: forgedToken, code: SAMPLE_CODE },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/invitations/accept",
            surface: "tenant",
            billing: "exempt",
          },
        ),
      );
      expect(res.status).toBe(404);
      expect(accessErrorBody.parse(await res.json())).toEqual({ error: "invitation_invalid" });
      expect(access.proveInvitation).toHaveBeenCalledTimes(1);
      expect(tenancy.findCommunityById).not.toHaveBeenCalled();
      expect(billing.assertWritable).not.toHaveBeenCalled();
      expect(access.acceptInvitation).not.toHaveBeenCalled();
    });

    it("accept: an unparsable token answers 404 with no SQL and no proveInvitation call", async () => {
      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/invitations/accept").handle(
          request(
            "/v1/invitations/accept",
            API_HOSTNAME,
            { token: "v1.forged_token_that_fails_parsing_or_proof", code: SAMPLE_CODE },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/invitations/accept",
            surface: "tenant",
            billing: "exempt",
          },
        ),
      );
      expect(res.status).toBe(404);
      expect(accessErrorBody.parse(await res.json())).toEqual({ error: "invitation_invalid" });
      expect(db.withAppTransaction).not.toHaveBeenCalled();
      expect(access.proveInvitation).not.toHaveBeenCalled();
    });

    it("pin 41 (a): create with a role without access.roles.manage gives 403 with no repository call", async () => {
      access.holdsPermission.mockImplementation(
        async (_tx: unknown, _userId: string, perm: string) => perm !== "access.roles.manage",
      );
      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/create").handle(
          request(
            "/v1/access/invitations/create",
            API_HOSTNAME,
            { communitySlug: "parish", email: "user@example.test", roleKey: "staff" },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/create",
            surface: "tenant",
            billing: "write",
          },
        ),
      );
      expect(res.status).toBe(403);
      expect(await res.text()).toBe("");
      expect(access.createInvitation).not.toHaveBeenCalled();
    });

    it("pin 41 (b): create with a contact without people.view gives 403 with no repository call", async () => {
      access.holdsPermission.mockImplementation(
        async (_tx: unknown, _userId: string, perm: string) => perm !== "people.view",
      );
      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/create").handle(
          request(
            "/v1/access/invitations/create",
            API_HOSTNAME,
            { communitySlug: "parish", email: "user@example.test", personId: PERSON_ID },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/create",
            surface: "tenant",
            billing: "write",
          },
        ),
      );
      expect(res.status).toBe(403);
      expect(await res.text()).toBe("");
      expect(access.createInvitation).not.toHaveBeenCalled();
    });

    it("pin 41 (c): list with access.users.view only gives 403 with no repository call", async () => {
      access.holdsPermission.mockImplementation(
        async (_tx: unknown, _userId: string, perm: string) => perm === "access.users.view",
      );
      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/list").handle(
          request(
            "/v1/access/invitations/list",
            API_HOSTNAME,
            { communitySlug: "parish" },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/list",
            surface: "tenant",
            billing: "read",
          },
        ),
      );
      expect(res.status).toBe(403);
      expect(await res.text()).toBe("");
      expect(access.listInvitations).not.toHaveBeenCalled();
    });

    it("pin 41 (d): resend and revoke require access.users.manage, while access.roles.manage alone gives 403", async () => {
      // Caller with only access.users.manage succeeds (200)
      access.holdsPermission.mockImplementation(
        async (_tx: unknown, _userId: string, perm: string) => perm === "access.users.manage",
      );
      const resendOk = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/resend").handle(
          request(
            "/v1/access/invitations/resend",
            API_HOSTNAME,
            { communitySlug: "parish", invitationId: INVITATION_ID },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/resend",
            surface: "tenant",
            billing: "write",
          },
        ),
      );
      expect(resendOk.status).toBe(200);

      const revokeOk = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/revoke").handle(
          request(
            "/v1/access/invitations/revoke",
            API_HOSTNAME,
            { communitySlug: "parish", invitationId: INVITATION_ID },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/revoke",
            surface: "tenant",
            billing: "write",
          },
        ),
      );
      expect(revokeOk.status).toBe(204);

      // Caller with only access.roles.manage gets 403
      access.holdsPermission.mockImplementation(
        async (_tx: unknown, _userId: string, perm: string) => perm === "access.roles.manage",
      );
      const resendFail = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/resend").handle(
          request(
            "/v1/access/invitations/resend",
            API_HOSTNAME,
            { communitySlug: "parish", invitationId: INVITATION_ID },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/resend",
            surface: "tenant",
            billing: "write",
          },
        ),
      );
      expect(resendFail.status).toBe(403);

      const revokeFail = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/revoke").handle(
          request(
            "/v1/access/invitations/revoke",
            API_HOSTNAME,
            { communitySlug: "parish", invitationId: INVITATION_ID },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/revoke",
            surface: "tenant",
            billing: "write",
          },
        ),
      );
      expect(revokeFail.status).toBe(403);
    });

    it("pin 41 (e): mail check runs after permissions so caller without rights gets 403, and revoke succeeds with mail unset", async () => {
      const unsetMailDeps = makeDeps({ mail: rejectingInvitationMail });

      // Caller without permissions gets 403 (not 503) on create with mail unset
      access.holdsPermission.mockResolvedValue(false);
      const createNoPerm = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/create", unsetMailDeps).handle(
          request(
            "/v1/access/invitations/create",
            API_HOSTNAME,
            { communitySlug: "parish", email: "user@example.test", roleKey: "staff" },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/create",
            surface: "tenant",
            billing: "write",
          },
        ),
      );
      expect(createNoPerm.status).toBe(403);

      // Caller with permissions gets 204 on revoke with mail unset
      access.holdsPermission.mockResolvedValue(true);
      const revokeOk = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/revoke", unsetMailDeps).handle(
          request(
            "/v1/access/invitations/revoke",
            API_HOSTNAME,
            { communitySlug: "parish", invitationId: INVITATION_ID },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/revoke",
            surface: "tenant",
            billing: "write",
          },
        ),
      );
      expect(revokeOk.status).toBe(204);
    });

    it("pin 42 (a): forced failure gives empty 500 without leaking error.message", async () => {
      const fixtureEmail = "leak-test@example.test";
      access.createInvitation.mockRejectedValueOnce(
        new Error(`database exploded with address ${fixtureEmail}`),
      );

      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/create").handle(
          request(
            "/v1/access/invitations/create",
            API_HOSTNAME,
            { communitySlug: "parish", email: fixtureEmail, roleKey: "staff" },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/create",
            surface: "tenant",
            billing: "write",
          },
        ),
      );
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(text).toBe("");
      expect(text).not.toContain(fixtureEmail);
      expect(text).not.toContain("database exploded");
    });

    it("pin 42 (b): every invitations list response carries cache-control: no-store", async () => {
      const resOk = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/list").handle(
          request(
            "/v1/access/invitations/list",
            API_HOSTNAME,
            { communitySlug: "parish" },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/list",
            surface: "tenant",
            billing: "read",
          },
        ),
      );
      expect(resOk.status).toBe(200);
      expect(resOk.headers.get("cache-control")).toBe("no-store");

      access.holdsPermission.mockResolvedValueOnce(false);
      const resForbidden = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/list").handle(
          request(
            "/v1/access/invitations/list",
            API_HOSTNAME,
            { communitySlug: "parish" },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/list",
            surface: "tenant",
            billing: "read",
          },
        ),
      );
      expect(resForbidden.status).toBe(403);
      expect(resForbidden.headers.get("cache-control")).toBe("no-store");

      access.listInvitations.mockRejectedValueOnce(new Error("failure"));
      const res500 = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/list").handle(
          request(
            "/v1/access/invitations/list",
            API_HOSTNAME,
            { communitySlug: "parish" },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/list",
            surface: "tenant",
            billing: "read",
          },
        ),
      );
      expect(res500.status).toBe(500);
      expect(res500.headers.get("cache-control")).toBe("no-store");
    });

    it("pin 42 (c): logs contain primitive values only and never contain the address or the token", async () => {
      const fixtureEmail = "sensitive-logger@example.test";
      access.createInvitation.mockRejectedValueOnce(
        new Error(`internal fail with ${fixtureEmail} and token ${validSampleToken}`),
      );

      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/create").handle(
          request(
            "/v1/access/invitations/create",
            API_HOSTNAME,
            { communitySlug: "parish", email: fixtureEmail, roleKey: "staff" },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/create",
            surface: "tenant",
            billing: "write",
          },
        ),
      );
      expect(res.status).toBe(500);
      expect(logCalls.length).toBeGreaterThan(0);

      for (const call of logCalls) {
        if (call.fields) {
          for (const val of Object.values(call.fields)) {
            const isPrimitive =
              typeof val === "string" ||
              typeof val === "number" ||
              typeof val === "boolean" ||
              val === null ||
              val === undefined;
            expect(isPrimitive).toBe(true);
          }
        }
        const rendered = util.inspect(call, { depth: null });
        expect(rendered).not.toContain(fixtureEmail);
        expect(rendered).not.toContain(validSampleToken);
      }
    });

    it("pin 51: compensation calls closeInvitationEmail once when createInvitation throws after addresses.create", async () => {
      access.createInvitation.mockImplementationOnce(async (_tx, addresses, input) => {
        await addresses.create({
          invitationId: input.invitationId,
          communityId: COMMUNITY,
          address: input.address,
          expiresAt: new Date(),
        });
        throw new Error("audit failure");
      });

      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/create").handle(
          request(
            "/v1/access/invitations/create",
            API_HOSTNAME,
            { communitySlug: "parish", email: "user@example.test", roleKey: "staff" },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/create",
            surface: "tenant",
            billing: "write",
          },
        ),
      );
      expect(res.status).toBe(500);
      expect(await res.text()).toBe("");
      expect(identity.closeInvitationEmail).toHaveBeenCalledTimes(1);
      expect(identity.closeInvitationEmail).toHaveBeenCalledWith(expect.anything(), INVITATION_ID);
    });

    it("pin L5 (i): accept route commits fake transaction on invitation_void giving 409", async () => {
      access.acceptInvitation.mockRejectedValueOnce(new access.AccessError("invitation_void"));

      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/invitations/accept").handle(
          request(
            "/v1/invitations/accept",
            API_HOSTNAME,
            { token: validSampleToken, code: SAMPLE_CODE },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/invitations/accept",
            surface: "tenant",
            billing: "exempt",
          },
        ),
      );
      expect(res.status).toBe(409);
      expect(accessErrorBody.parse(await res.json())).toEqual({ error: "invitation_void" });
      expect(lastTx().committed).toBe(true);
      expect(lastTx().rolledBack).toBe(false);
    });

    it("pin L5 (ii): create route rolls back fake transaction on already_invited giving 409", async () => {
      access.createInvitation.mockRejectedValueOnce(new access.AccessError("already_invited"));

      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/create").handle(
          request(
            "/v1/access/invitations/create",
            API_HOSTNAME,
            { communitySlug: "parish", email: "user@example.test", roleKey: "staff" },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/create",
            surface: "tenant",
            billing: "write",
          },
        ),
      );
      expect(res.status).toBe(409);
      expect(accessErrorBody.parse(await res.json())).toEqual({ error: "already_invited" });
      expect(lastTx().rolledBack).toBe(true);
      expect(lastTx().committed).toBe(false);
    });

    it("pin 132: create with a child's person id answers the 404 person_not_found of a missing person (checkpoint 2, L4)", async () => {
      // A child's id is not confirmed to anyone: the answer is the one for a person that does not
      // exist, in the status, the body and the headers.
      const create = () =>
        withRequest({ requestId: REQUEST_ID }, () =>
          route("/v1/access/invitations/create").handle(
            request(
              "/v1/access/invitations/create",
              API_HOSTNAME,
              { communitySlug: "parish", email: "user@example.test", personId: PERSON_ID },
              `Bearer ${TOKEN}`,
            ),
            {
              method: "POST",
              pattern: "/v1/access/invitations/create",
              surface: "tenant",
              billing: "write",
            },
          ),
        );

      access.createInvitation.mockRejectedValueOnce(new access.AccessError("person_minor"));
      const child = await create();
      access.createInvitation.mockRejectedValueOnce(new access.AccessError("person_not_found"));
      const missing = await create();

      expect(child.status).toBe(404);
      expect(accessErrorBody.parse(await child.json())).toEqual({ error: "person_not_found" });
      expect(missing.status).toBe(404);
      expect(accessErrorBody.parse(await missing.json())).toEqual({ error: "person_not_found" });
      expect([...child.headers.entries()]).toEqual([...missing.headers.entries()]);
    });
  });

  describe("Handler flows and edge cases", () => {
    it("create: success returns 201 with invitationId and the code, and sends email", async () => {
      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/create").handle(
          request(
            "/v1/access/invitations/create",
            API_HOSTNAME,
            { communitySlug: "parish", email: "new-user@example.test", roleKey: "staff" },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/create",
            surface: "tenant",
            billing: "write",
          },
        ),
      );
      expect(res.status).toBe(201);
      const data = createInvitationResponse.parse(await res.json());
      expect(data.invitationId).toBe(INVITATION_ID);
      expect(data.code).toBe(SHOWN_CODE);
      expect(mail.send).toHaveBeenCalledWith({
        to: "new-user@example.test",
        communitySlug: "parish",
        link: `${ADMIN_ORIGIN}/#invite=${validSampleToken}`,
        expiresAt: expect.any(Date),
      });
    });

    it("create: mail failure calls deleteInvitationAfterMailFailure and returns empty 503", async () => {
      mail.send = vi.fn(async () => {
        throw new Error("SES send rejected");
      });
      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/create").handle(
          request(
            "/v1/access/invitations/create",
            API_HOSTNAME,
            { communitySlug: "parish", email: "new-user@example.test", roleKey: "staff" },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/create",
            surface: "tenant",
            billing: "write",
          },
        ),
      );
      expect(res.status).toBe(503);
      expect(await res.text()).toBe("");
      expect(access.deleteInvitationAfterMailFailure).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        {
          invitationId: INVITATION_ID,
          actorUserId: USER,
          now: expect.any(Date),
        },
      );
    });

    it("resend: success returns 200 with the new code and sends email", async () => {
      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/resend").handle(
          request(
            "/v1/access/invitations/resend",
            API_HOSTNAME,
            { communitySlug: "parish", invitationId: INVITATION_ID },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/resend",
            surface: "tenant",
            billing: "write",
          },
        ),
      );
      expect(res.status).toBe(200);
      expect(resendInvitationResponse.parse(await res.json())).toEqual({ code: SHOWN_CODE });
      expect(identity.openInvitationEmails).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        [INVITATION_ID],
      );
      expect(mail.send).toHaveBeenCalledWith({
        to: "invitee@example.test",
        communitySlug: "parish",
        link: `${ADMIN_ORIGIN}/#invite=${validSampleToken}`,
        expiresAt: expect.any(Date),
      });
    });

    it("resend: mail failure calls voidInvitationAfterMailFailure and returns empty 503", async () => {
      mail.send = vi.fn(async () => {
        throw new Error("SES send rejected");
      });
      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/resend").handle(
          request(
            "/v1/access/invitations/resend",
            API_HOSTNAME,
            { communitySlug: "parish", invitationId: INVITATION_ID },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/resend",
            surface: "tenant",
            billing: "write",
          },
        ),
      );
      expect(res.status).toBe(503);
      expect(await res.text()).toBe("");
      expect(access.voidInvitationAfterMailFailure).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        {
          invitationId: INVITATION_ID,
          actorUserId: USER,
          now: expect.any(Date),
        },
      );
    });

    it("revoke: success returns 204 and sends no email", async () => {
      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/revoke").handle(
          request(
            "/v1/access/invitations/revoke",
            API_HOSTNAME,
            { communitySlug: "parish", invitationId: INVITATION_ID },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/revoke",
            surface: "tenant",
            billing: "write",
          },
        ),
      );
      expect(res.status).toBe(204);
      expect(access.revokeInvitation).toHaveBeenCalled();
      expect(mail.send).not.toHaveBeenCalled();
    });

    it("list: success returns 200 with formatted invitations", async () => {
      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/access/invitations/list").handle(
          request(
            "/v1/access/invitations/list",
            API_HOSTNAME,
            { communitySlug: "parish" },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/access/invitations/list",
            surface: "tenant",
            billing: "read",
          },
        ),
      );
      expect(res.status).toBe(200);
      const data = listInvitationsResponse.parse(await res.json());
      expect(data.invitations).toHaveLength(1);
      expect(data.invitations[0]?.email).toBe("invitee@example.test");
      expect(data.invitations[0]?.expiresAt).toBe("2026-11-22T00:00:00.000Z");
    });

    it("accept: success returns 200 with communitySlug", async () => {
      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/invitations/accept").handle(
          request(
            "/v1/invitations/accept",
            API_HOSTNAME,
            { token: validSampleToken, code: SAMPLE_CODE },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/invitations/accept",
            surface: "tenant",
            billing: "exempt",
          },
        ),
      );
      expect(res.status).toBe(200);
      const data = acceptInvitationResponse.parse(await res.json());
      expect(data.communitySlug).toBe("parish");
      expect(access.acceptInvitation).toHaveBeenCalled();
    });

    it("accept: billing read-only returns empty 402", async () => {
      billing.assertWritable.mockRejectedValueOnce(new BillingReadOnly("read_only"));
      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/invitations/accept").handle(
          request(
            "/v1/invitations/accept",
            API_HOSTNAME,
            { token: validSampleToken, code: SAMPLE_CODE },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/invitations/accept",
            surface: "tenant",
            billing: "exempt",
          },
        ),
      );
      expect(res.status).toBe(402);
      expect(await res.text()).toBe("");
      expect(access.acceptInvitation).not.toHaveBeenCalled();
    });

    it("accept: a suspended community answers 423 community_suspended and accepts nothing (spec setting 10)", async () => {
      tenancy.isCommunitySuspended.mockResolvedValueOnce(true);
      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/invitations/accept").handle(
          request(
            "/v1/invitations/accept",
            API_HOSTNAME,
            { token: validSampleToken, code: SAMPLE_CODE },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/invitations/accept",
            surface: "tenant",
            billing: "exempt",
          },
        ),
      );
      expect(res.status).toBe(423);
      expect(await res.json()).toEqual({ error: "community_suspended" });
      expect(tenancy.isCommunitySuspended).toHaveBeenCalledWith(expect.anything(), {
        orgId: ORG,
        communityId: COMMUNITY,
      });
      expect(access.acceptInvitation).not.toHaveBeenCalled();
    });

    it("accept: billing read-only and suspended together answer 402, not 423", async () => {
      billing.assertWritable.mockRejectedValueOnce(new BillingReadOnly("read_only"));
      tenancy.isCommunitySuspended.mockResolvedValue(true);
      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/invitations/accept").handle(
          request(
            "/v1/invitations/accept",
            API_HOSTNAME,
            { token: validSampleToken, code: SAMPLE_CODE },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/invitations/accept",
            surface: "tenant",
            billing: "exempt",
          },
        ),
      );
      expect(res.status).toBe(402);
      expect(await res.text()).toBe("");
      expect(access.acceptInvitation).not.toHaveBeenCalled();
    });

    it("accept: wrong_address returns 403 with json error", async () => {
      access.acceptInvitation.mockRejectedValueOnce(new access.AccessError("wrong_address"));
      const res = await withRequest({ requestId: REQUEST_ID }, () =>
        route("/v1/invitations/accept").handle(
          request(
            "/v1/invitations/accept",
            API_HOSTNAME,
            { token: validSampleToken, code: SAMPLE_CODE },
            `Bearer ${TOKEN}`,
          ),
          {
            method: "POST",
            pattern: "/v1/invitations/accept",
            surface: "tenant",
            billing: "exempt",
          },
        ),
      );
      expect(res.status).toBe(403);
      expect(accessErrorBody.parse(await res.json())).toEqual({ error: "wrong_address" });
    });

    it("accept: a refused code returns 403 and rolls the tenant transaction back", async () => {
      access.acceptInvitation.mockRejectedValueOnce(
        new access.AccessError("invitation_code_invalid"),
      );
      const res = await postInvitation("/v1/invitations/accept", {
        token: validSampleToken,
        code: SAMPLE_CODE,
      });
      expect(res.status).toBe(403);
      expect(accessErrorBody.parse(await res.json())).toEqual({ error: "invitation_code_invalid" });
      expect(lastTx()).toEqual({ committed: false, rolledBack: true });
    });

    it("create: a 403 appends exactly one access.permission.denied event and the repository is not called", async () => {
      access.holdsPermission.mockResolvedValue(false);
      const res = await postInvitation("/v1/access/invitations/create", {
        communitySlug: "parish",
        email: "user@example.test",
        roleKey: "staff",
      });
      expect(res.status).toBe(403);
      expect(await res.text()).toBe("");
      expectOneDenial("access.users.manage");
      expect(access.createInvitation).not.toHaveBeenCalled();
    });

    it("list: a 403 appends exactly one access.permission.denied event and the repository is not called", async () => {
      access.holdsPermission.mockResolvedValue(false);
      const res = await postInvitation("/v1/access/invitations/list", {
        communitySlug: "parish",
      });
      expect(res.status).toBe(403);
      expect(await res.text()).toBe("");
      expectOneDenial("access.users.view");
      expect(access.listInvitations).not.toHaveBeenCalled();
    });

    it("resend: a 403 appends exactly one access.permission.denied event and the repository is not called", async () => {
      access.holdsPermission.mockResolvedValue(false);
      const res = await postInvitation("/v1/access/invitations/resend", {
        communitySlug: "parish",
        invitationId: INVITATION_ID,
      });
      expect(res.status).toBe(403);
      expect(await res.text()).toBe("");
      expectOneDenial("access.users.manage");
      expect(access.resendInvitation).not.toHaveBeenCalled();
    });

    it("revoke: a 403 appends exactly one access.permission.denied event and the repository is not called", async () => {
      access.holdsPermission.mockResolvedValue(false);
      const res = await postInvitation("/v1/access/invitations/revoke", {
        communitySlug: "parish",
        invitationId: INVITATION_ID,
      });
      expect(res.status).toBe(403);
      expect(await res.text()).toBe("");
      expectOneDenial("access.users.manage");
      expect(access.revokeInvitation).not.toHaveBeenCalled();
    });

    it("every route denial writes a registered audit purpose", async () => {
      const denialPurposes = new Set([
        "access.users.manage",
        "access.users.view",
        "access.roles.manage",
        "access.roles.view",
        "people.person.view",
      ]);
      const customRoleId = "00000000-0000-4000-8000-000000000013";
      const cases: { path: string; body: Record<string, unknown>; missing: string }[] = [
        {
          path: "/v1/access/invitations/create",
          body: { communitySlug: "parish", email: "user@example.test", roleKey: "staff" },
          missing: "access.users.manage",
        },
        {
          path: "/v1/access/invitations/create",
          body: { communitySlug: "parish", email: "user@example.test", roleKey: "staff" },
          missing: "access.roles.manage",
        },
        {
          path: "/v1/access/invitations/create",
          body: { communitySlug: "parish", email: "user@example.test", customRoleId },
          missing: "access.roles.manage",
        },
        {
          path: "/v1/access/invitations/create",
          body: { communitySlug: "parish", email: "user@example.test", personId: PERSON_ID },
          missing: "people.view",
        },
        {
          path: "/v1/access/invitations/create",
          body: { communitySlug: "parish", email: "user@example.test", personId: PERSON_ID },
          missing: "access.users.manage",
        },
        {
          path: "/v1/access/invitations/list",
          body: { communitySlug: "parish" },
          missing: "access.users.view",
        },
        {
          path: "/v1/access/invitations/list",
          body: { communitySlug: "parish" },
          missing: "access.roles.view",
        },
        {
          path: "/v1/access/invitations/resend",
          body: { communitySlug: "parish", invitationId: INVITATION_ID },
          missing: "access.users.manage",
        },
        {
          path: "/v1/access/invitations/revoke",
          body: { communitySlug: "parish", invitationId: INVITATION_ID },
          missing: "access.users.manage",
        },
      ];

      for (const item of cases) {
        db.appendAuditEvent.mockClear();
        access.holdsPermission.mockImplementation(
          async (_tx: unknown, _userId: string, perm: string) => perm !== item.missing,
        );
        const res = await postInvitation(item.path, item.body);
        expect(res.status).toBe(403);
        expect(db.appendAuditEvent).toHaveBeenCalled();
        for (const call of db.appendAuditEvent.mock.calls) {
          const input = (call as unknown as [unknown, { purpose?: unknown }])[1];
          expect(typeof input.purpose).toBe("string");
          expect(denialPurposes.has(input.purpose as string)).toBe(true);
          expect(input.purpose).toBe(
            item.missing === "people.view" ? "people.person.view" : item.missing,
          );
        }
      }
    });

    it("create with IdentityError invalid_email from create gives an empty 400", async () => {
      identity.createInvitationEmail.mockRejectedValueOnce(
        new identityModule.IdentityError("invalid_email"),
      );
      const res = await postInvitation("/v1/access/invitations/create", {
        communitySlug: "parish",
        email: "not-valid@example.test",
        roleKey: "staff",
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toBe("");
    });

    it("list returns email null for a row with no open address", async () => {
      access.listInvitations.mockResolvedValueOnce([
        {
          id: INVITATION_ID,
          email: null,
          roleKey: "staff",
          customRoleId: null,
          linksContact: false,
          expiresAt: new Date("2026-11-22T00:00:00.000Z"),
          canResend: false,
        },
      ]);
      const res = await postInvitation("/v1/access/invitations/list", {
        communitySlug: "parish",
      });
      expect(res.status).toBe(200);
      const data = listInvitationsResponse.parse(await res.json());
      expect(data.invitations[0]?.email).toBe(null);
    });

    it("create and resend mail failure logs contain neither the address nor the token", async () => {
      const createAddress = "new-user@example.test";
      mail.send = vi.fn(async () => {
        throw new Error("SES send rejected");
      });
      const created = await postInvitation("/v1/access/invitations/create", {
        communitySlug: "parish",
        email: createAddress,
        roleKey: "staff",
      });
      expect(created.status).toBe(503);
      expect(await created.text()).toBe("");
      for (const call of logCalls) {
        const rendered = util.inspect(call, { depth: null });
        expect(rendered).not.toContain(createAddress);
        expect(rendered).not.toContain(validSampleToken);
      }

      logCalls = [];
      const resendAddress = "invitee@example.test";
      const resent = await postInvitation("/v1/access/invitations/resend", {
        communitySlug: "parish",
        invitationId: INVITATION_ID,
      });
      expect(resent.status).toBe(503);
      expect(await resent.text()).toBe("");
      for (const call of logCalls) {
        const rendered = util.inspect(call, { depth: null });
        expect(rendered).not.toContain(resendAddress);
        expect(rendered).not.toContain(validSampleToken);
      }
    });

    it("resend invitation_not_found rolls back the fake transaction", async () => {
      access.resendInvitation.mockRejectedValueOnce(new access.AccessError("invitation_not_found"));
      const res = await postInvitation("/v1/access/invitations/resend", {
        communitySlug: "parish",
        invitationId: INVITATION_ID,
      });
      expect(res.status).toBe(404);
      expect(accessErrorBody.parse(await res.json())).toEqual({ error: "invitation_not_found" });
      expect(lastTx().rolledBack).toBe(true);
    });

    it("create and resend give an empty 503 when ADMIN_ORIGIN is unset, and revoke still gives 204", async () => {
      const unsetOrigin = makeDeps({ adminOrigin: undefined });
      const created = await postInvitation(
        "/v1/access/invitations/create",
        { communitySlug: "parish", email: "user@example.test", roleKey: "staff" },
        unsetOrigin,
      );
      expect(created.status).toBe(503);
      expect(await created.text()).toBe("");

      const resent = await postInvitation(
        "/v1/access/invitations/resend",
        { communitySlug: "parish", invitationId: INVITATION_ID },
        unsetOrigin,
      );
      expect(resent.status).toBe(503);
      expect(await resent.text()).toBe("");

      const revoked = await postInvitation(
        "/v1/access/invitations/revoke",
        { communitySlug: "parish", invitationId: INVITATION_ID },
        unsetOrigin,
      );
      expect(revoked.status).toBe(204);
    });

    it("accept gives 404 invitation_invalid when findCommunityById finds no community or one in another org", async () => {
      tenancy.findCommunityById.mockResolvedValueOnce(null);
      const missing = await postInvitation("/v1/invitations/accept", {
        token: validSampleToken,
        code: SAMPLE_CODE,
      });
      expect(missing.status).toBe(404);
      expect(accessErrorBody.parse(await missing.json())).toEqual({ error: "invitation_invalid" });
      expect(access.acceptInvitation).not.toHaveBeenCalled();

      tenancy.findCommunityById.mockResolvedValueOnce({
        id: COMMUNITY,
        organisationId: "00000000-0000-4000-8000-0000000000ee",
        slug: "other-parish",
      });
      const otherOrg = await postInvitation("/v1/invitations/accept", {
        token: validSampleToken,
        code: SAMPLE_CODE,
      });
      expect(otherOrg.status).toBe(404);
      expect(accessErrorBody.parse(await otherOrg.json())).toEqual({
        error: "invitation_invalid",
      });
      expect(access.acceptInvitation).not.toHaveBeenCalled();
    });

    it("resend: open throws after commit, the void path is called, and the answer is 503", async () => {
      identity.openInvitationEmails.mockRejectedValueOnce(new Error("open failed"));
      const res = await postInvitation("/v1/access/invitations/resend", {
        communitySlug: "parish",
        invitationId: INVITATION_ID,
      });
      expect(res.status).toBe(503);
      expect(await res.text()).toBe("");
      expect(access.voidInvitationAfterMailFailure).toHaveBeenCalledTimes(1);
    });

    it("an unmapped AccessError gives an empty 500 and one log line with errorClass and no address or token", async () => {
      const fixtureEmail = "unmapped@example.test";
      access.createInvitation.mockRejectedValueOnce(new access.AccessError("not_found"));
      const res = await postInvitation("/v1/access/invitations/create", {
        communitySlug: "parish",
        email: fixtureEmail,
        roleKey: "staff",
      });
      expect(res.status).toBe(500);
      expect(await res.text()).toBe("");
      expect(logCalls).toHaveLength(1);
      expect(logCalls[0]?.fields).toMatchObject({
        path: "/v1/access/invitations/create",
        status: 500,
        requestId: REQUEST_ID,
        errorClass: "AccessError",
      });
      const rendered = util.inspect(logCalls, { depth: null });
      expect(rendered).not.toContain(fixtureEmail);
      expect(rendered).not.toContain(validSampleToken);
    });
  });

  describe("cache-control", () => {
    const CREATE = "/v1/access/invitations/create";
    const RESEND = "/v1/access/invitations/resend";
    const bodies = {
      [CREATE]: { communitySlug: "parish", email: "user@example.test", roleKey: "staff" },
      [RESEND]: { communitySlug: "parish", invitationId: INVITATION_ID },
    };

    type Case = { name: string; status: number; arrange?: () => void; body?: unknown };

    function cases(path: typeof CREATE | typeof RESEND): Case[] {
      const repository = path === CREATE ? access.createInvitation : access.resendInvitation;
      return [
        { name: "success", status: path === CREATE ? 201 : 200 },
        { name: "bad body", status: 400, body: {} },
        {
          name: "no session",
          status: 401,
          arrange: () => identity.readSession.mockResolvedValueOnce(null),
        },
        {
          name: "unknown community",
          status: 403,
          arrange: () => tenancy.findCommunityBySlug.mockResolvedValueOnce(null),
        },
        {
          name: "no permission",
          status: 403,
          arrange: () => access.holdsPermission.mockResolvedValueOnce(false),
        },
        {
          name: "billing read-only",
          status: 402,
          arrange: () =>
            billing.assertWritable.mockRejectedValueOnce(new BillingReadOnly("read_only")),
        },
        {
          name: "refused inside the transaction",
          status: 409,
          arrange: () => repository.mockRejectedValueOnce(new access.AccessError("too_many")),
        },
        {
          name: "mail failure",
          status: 503,
          arrange: () => vi.mocked(mail.send).mockRejectedValueOnce(new Error("rejected")),
        },
        {
          name: "internal error",
          status: 500,
          arrange: () => repository.mockRejectedValueOnce(new Error("failure")),
        },
      ];
    }

    for (const path of [CREATE, RESEND] as const) {
      it(`carries no-store on every answer of ${path}`, async () => {
        const answers: { name: string; status: number; cache: string | null }[] = [];
        for (const item of cases(path)) {
          item.arrange?.();
          const res = await postInvitation(path, item.body ?? bodies[path]);
          answers.push({
            name: item.name,
            status: res.status,
            cache: res.headers.get("cache-control"),
          });
        }
        const foreign = await withRequest({ requestId: REQUEST_ID }, () =>
          route(path).handle(request(path, "other.example.test", bodies[path])),
        );
        answers.push({
          name: "foreign host",
          status: foreign.status,
          cache: foreign.headers.get("cache-control"),
        });

        expect(answers).toEqual(
          [...cases(path), { name: "foreign host", status: 404 }].map(({ name, status }) => ({
            name,
            status,
            cache: "no-store",
          })),
        );
      });
    }

    it("carries no-store on every answer of /v1/invitations/accept", async () => {
      const ACCEPT = "/v1/invitations/accept";
      const body = { token: validSampleToken, code: SAMPLE_CODE };
      const refusedByRepository = (code: string) => () =>
        access.acceptInvitation.mockRejectedValueOnce(new access.AccessError(code));
      const items: Case[] = [
        { name: "success", status: 200 },
        { name: "bad body", status: 400, body: {} },
        {
          name: "no session",
          status: 401,
          arrange: () => identity.readSession.mockResolvedValueOnce(null),
        },
        {
          name: "unparsable token",
          status: 404,
          body: { token: "v1.forged_token_that_fails_parsing_or_proof", code: SAMPLE_CODE },
        },
        {
          name: "unproven token",
          status: 404,
          arrange: () => access.proveInvitation.mockResolvedValueOnce("invalid"),
        },
        {
          name: "unknown community",
          status: 404,
          arrange: () => tenancy.findCommunityById.mockResolvedValueOnce(null),
        },
        {
          name: "billing read-only",
          status: 402,
          arrange: () =>
            billing.assertWritable.mockRejectedValueOnce(new BillingReadOnly("read_only")),
        },
        {
          name: "suspended",
          status: 423,
          arrange: () => tenancy.isCommunitySuspended.mockResolvedValueOnce(true),
        },
        {
          name: "wrong code",
          status: 403,
          arrange: refusedByRepository("invitation_code_invalid"),
        },
        { name: "wrong address", status: 403, arrange: refusedByRepository("wrong_address") },
        { name: "void", status: 409, arrange: refusedByRepository("invitation_void") },
        { name: "closed", status: 404, arrange: refusedByRepository("invitation_invalid") },
        {
          name: "refused outside the transaction",
          status: 404,
          arrange: () =>
            access.proveInvitation.mockRejectedValueOnce(
              new access.AccessError("invitation_invalid"),
            ),
        },
        {
          name: "internal error",
          status: 500,
          arrange: () => access.acceptInvitation.mockRejectedValueOnce(new Error("failure")),
        },
      ];

      const answers: { name: string; status: number; cache: string | null }[] = [];
      for (const item of items) {
        item.arrange?.();
        const res = await postInvitation(ACCEPT, item.body ?? body);
        answers.push({
          name: item.name,
          status: res.status,
          cache: res.headers.get("cache-control"),
        });
      }
      const foreign = await withRequest({ requestId: REQUEST_ID }, () =>
        route(ACCEPT).handle(request(ACCEPT, "other.example.test", body)),
      );
      answers.push({
        name: "foreign host",
        status: foreign.status,
        cache: foreign.headers.get("cache-control"),
      });

      expect(answers).toEqual(
        [...items, { name: "foreign host", status: 404 }].map(({ name, status }) => ({
          name,
          status,
          cache: "no-store",
        })),
      );
    });
  });

  describe("resend compensation", () => {
    it("resend compensates when refresh succeeded and the transaction then failed", async () => {
      access.resendInvitation.mockImplementationOnce(async (_tx, addresses, input) => {
        await addresses.refresh({
          invitationId: input.invitationId,
          expiresAt: new Date("2026-11-22T00:00:00.000Z"),
        });
        throw new Error("app transaction failed");
      });
      const res = await postInvitation("/v1/access/invitations/resend", {
        communitySlug: "parish",
        invitationId: INVITATION_ID,
      });
      expect(res.status).toBe(500);
      expect(await res.text()).toBe("");
      expect(identity.closeInvitationEmail).toHaveBeenCalledTimes(1);
      expect(identity.closeInvitationEmail).toHaveBeenCalledWith(expect.anything(), INVITATION_ID);
      expect(access.voidInvitationAfterMailFailure).toHaveBeenCalledTimes(1);
      expect(access.voidInvitationAfterMailFailure).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          invitationId: INVITATION_ID,
          actorUserId: USER,
          now: expect.any(Date),
        }),
      );
      const lastTxCall =
        db.withAppTransaction.mock.calls[db.withAppTransaction.mock.calls.length - 1];
      expect(lastTxCall?.[1]).toEqual({ orgId: ORG, communityId: COMMUNITY });
    });

    it("resend compensation closes before it voids", async () => {
      access.resendInvitation.mockImplementationOnce(async (_tx, addresses, input) => {
        await addresses.refresh({
          invitationId: input.invitationId,
          expiresAt: new Date("2026-11-22T00:00:00.000Z"),
        });
        throw new Error("app transaction failed");
      });
      const res = await postInvitation("/v1/access/invitations/resend", {
        communitySlug: "parish",
        invitationId: INVITATION_ID,
      });
      expect(res.status).toBe(500);
      expect(identity.closeInvitationEmail).toHaveBeenCalledTimes(1);
      expect(access.voidInvitationAfterMailFailure).toHaveBeenCalledTimes(1);
      const closeOrder = identity.closeInvitationEmail.mock.invocationCallOrder[0] ?? 0;
      const voidOrder = access.voidInvitationAfterMailFailure.mock.invocationCallOrder[0] ?? 0;
      expect(closeOrder).toBeGreaterThan(0);
      expect(closeOrder).toBeLessThan(voidOrder);
    });

    it("resend compensates when refresh threw", async () => {
      identity.refreshInvitationEmail.mockRejectedValueOnce(new Error("refresh threw"));
      access.resendInvitation.mockImplementationOnce(async (_tx, addresses, input) => {
        await addresses.refresh({
          invitationId: input.invitationId,
          expiresAt: new Date("2026-11-22T00:00:00.000Z"),
        });
        return {
          token: validSampleToken,
          expiresAt: new Date("2026-11-22T00:00:00.000Z"),
        };
      });
      const res = await postInvitation("/v1/access/invitations/resend", {
        communitySlug: "parish",
        invitationId: INVITATION_ID,
      });
      expect(res.status).toBe(500);
      expect(await res.text()).toBe("");
      expect(identity.closeInvitationEmail).toHaveBeenCalledTimes(1);
      expect(identity.closeInvitationEmail).toHaveBeenCalledWith(expect.anything(), INVITATION_ID);
      expect(access.voidInvitationAfterMailFailure).toHaveBeenCalledTimes(1);
      expect(access.voidInvitationAfterMailFailure).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          invitationId: INVITATION_ID,
          actorUserId: USER,
          now: expect.any(Date),
        }),
      );
    });

    it("resend compensates after a rejected commit", async () => {
      access.resendInvitation.mockImplementationOnce(async (_tx, addresses, input) => {
        await addresses.refresh({
          invitationId: input.invitationId,
          expiresAt: new Date("2026-11-22T00:00:00.000Z"),
        });
        return {
          token: validSampleToken,
          expiresAt: new Date("2026-11-22T00:00:00.000Z"),
        };
      });
      let refreshed = false;
      identity.refreshInvitationEmail.mockImplementation(async () => {
        refreshed = true;
        return "A".repeat(16);
      });
      db.withAppTransaction.mockImplementation(async (_sql, _scope, callback) => {
        const result = await callback({} as never);
        if (refreshed && access.voidInvitationAfterMailFailure.mock.calls.length === 0) {
          throw new Error("commit rejected");
        }
        return result;
      });
      const res = await postInvitation("/v1/access/invitations/resend", {
        communitySlug: "parish",
        invitationId: INVITATION_ID,
      });
      expect(res.status).toBe(500);
      expect(await res.text()).toBe("");
      expect(identity.closeInvitationEmail).toHaveBeenCalledTimes(1);
      expect(access.voidInvitationAfterMailFailure).toHaveBeenCalledTimes(1);
    });

    it("resend compensates on a mapped error after refresh", async () => {
      access.resendInvitation.mockImplementationOnce(async (_tx, addresses, input) => {
        await addresses.refresh({
          invitationId: input.invitationId,
          expiresAt: new Date("2026-11-22T00:00:00.000Z"),
        });
        throw new access.AccessError("invitation_not_found");
      });
      const resNotFound = await postInvitation("/v1/access/invitations/resend", {
        communitySlug: "parish",
        invitationId: INVITATION_ID,
      });
      expect(resNotFound.status).toBe(404);
      expect(identity.closeInvitationEmail).toHaveBeenCalledTimes(1);
      expect(access.voidInvitationAfterMailFailure).toHaveBeenCalledTimes(1);

      identity.closeInvitationEmail.mockClear();
      access.voidInvitationAfterMailFailure.mockClear();

      access.resendInvitation.mockImplementationOnce(async (_tx, addresses, input) => {
        await addresses.refresh({
          invitationId: input.invitationId,
          expiresAt: new Date("2026-11-22T00:00:00.000Z"),
        });
        throw new access.AccessError("forbidden");
      });
      const resForbidden = await postInvitation("/v1/access/invitations/resend", {
        communitySlug: "parish",
        invitationId: INVITATION_ID,
      });
      expect(resForbidden.status).toBe(403);
      expect(identity.closeInvitationEmail).toHaveBeenCalledTimes(1);
      expect(access.voidInvitationAfterMailFailure).toHaveBeenCalledTimes(1);
    });

    it("resend does not compensate when refresh returned false", async () => {
      identity.refreshInvitationEmail.mockResolvedValueOnce(null);
      access.resendInvitation.mockImplementationOnce(async (_tx, addresses, input) => {
        const refreshed = await addresses.refresh({
          invitationId: input.invitationId,
          expiresAt: new Date("2026-11-22T00:00:00.000Z"),
        });
        if (!refreshed) {
          throw new access.AccessError("invitation_not_found");
        }
        return {
          token: validSampleToken,
          expiresAt: new Date("2026-11-22T00:00:00.000Z"),
        };
      });
      const res = await postInvitation("/v1/access/invitations/resend", {
        communitySlug: "parish",
        invitationId: INVITATION_ID,
      });
      expect(res.status).toBe(404);
      expect(identity.closeInvitationEmail).not.toHaveBeenCalled();
      expect(access.voidInvitationAfterMailFailure).not.toHaveBeenCalled();
    });

    it("resend with an unknown invitation does not compensate", async () => {
      access.resendInvitation.mockRejectedValueOnce(new access.AccessError("invitation_not_found"));
      const res = await postInvitation("/v1/access/invitations/resend", {
        communitySlug: "parish",
        invitationId: INVITATION_ID,
      });
      expect(res.status).toBe(404);
      expect(identity.closeInvitationEmail).not.toHaveBeenCalled();
      expect(access.voidInvitationAfterMailFailure).not.toHaveBeenCalled();
    });

    it("resend compensation still closes when the void fails", async () => {
      access.voidInvitationAfterMailFailure.mockRejectedValueOnce(new Error("void failed"));
      access.resendInvitation.mockImplementationOnce(async (_tx, addresses, input) => {
        await addresses.refresh({
          invitationId: input.invitationId,
          expiresAt: new Date("2026-11-22T00:00:00.000Z"),
        });
        throw new Error("resend failure");
      });
      const res = await postInvitation("/v1/access/invitations/resend", {
        communitySlug: "parish",
        invitationId: INVITATION_ID,
      });
      expect(res.status).toBe(500);
      expect(await res.text()).toBe("");
      expect(identity.closeInvitationEmail).toHaveBeenCalledTimes(1);
      expect(access.voidInvitationAfterMailFailure).toHaveBeenCalledTimes(1);
    });

    it("resend compensation still voids when the close fails", async () => {
      identity.closeInvitationEmail.mockRejectedValueOnce(new Error("close failed"));
      access.resendInvitation.mockImplementationOnce(async (_tx, addresses, input) => {
        await addresses.refresh({
          invitationId: input.invitationId,
          expiresAt: new Date("2026-11-22T00:00:00.000Z"),
        });
        throw new Error("resend failure");
      });
      const res = await postInvitation("/v1/access/invitations/resend", {
        communitySlug: "parish",
        invitationId: INVITATION_ID,
      });
      expect(res.status).toBe(500);
      expect(await res.text()).toBe("");
      expect(identity.closeInvitationEmail).toHaveBeenCalledTimes(1);
      expect(access.voidInvitationAfterMailFailure).toHaveBeenCalledTimes(1);
    });

    it("resend compensation still voids when the compensation log throws", async () => {
      identity.closeInvitationEmail.mockRejectedValueOnce(new Error("close failed"));
      access.resendInvitation.mockImplementationOnce(async (_tx, addresses, input) => {
        await addresses.refresh({
          invitationId: input.invitationId,
          expiresAt: new Date("2026-11-22T00:00:00.000Z"),
        });
        throw new Error("resend failure");
      });
      const depsWithFailingCompensationLog = makeDeps({
        log: (message, fields) => {
          if (message === "compensation") {
            throw new Error("log failure");
          }
          logCalls.push({ message, fields });
        },
      });
      const res = await postInvitation(
        "/v1/access/invitations/resend",
        {
          communitySlug: "parish",
          invitationId: INVITATION_ID,
        },
        depsWithFailingCompensationLog,
      );
      expect(res.status).toBe(500);
      expect(await res.text()).toBe("");
      expect(access.voidInvitationAfterMailFailure).toHaveBeenCalledTimes(1);
    });

    it("resend compensation runs once", async () => {
      access.resendInvitation.mockImplementationOnce(async (_tx, addresses, input) => {
        await addresses.refresh({
          invitationId: input.invitationId,
          expiresAt: new Date("2026-11-22T00:00:00.000Z"),
        });
        throw new access.AccessError("invalid_role");
      });
      let requestLogThrown = false;
      const depsWithFailingLog = makeDeps({
        log: (message, fields) => {
          if (message === "request" && !requestLogThrown) {
            requestLogThrown = true;
            throw new Error("log failure");
          }
          logCalls.push({ message, fields });
        },
      });
      const res = await postInvitation(
        "/v1/access/invitations/resend",
        {
          communitySlug: "parish",
          invitationId: INVITATION_ID,
        },
        depsWithFailingLog,
      );
      expect(res.status).toBe(500);
      expect(requestLogThrown).toBe(true);
      expect(identity.closeInvitationEmail).toHaveBeenCalledTimes(1);
      expect(access.voidInvitationAfterMailFailure).toHaveBeenCalledTimes(1);
    });

    it("resend compensation logs only route, step, error class and request id", async () => {
      identity.closeInvitationEmail.mockRejectedValueOnce(new Error("close failed"));
      access.voidInvitationAfterMailFailure.mockRejectedValueOnce(new TypeError("void failed"));
      access.resendInvitation.mockImplementationOnce(async (_tx, addresses, input) => {
        await addresses.refresh({
          invitationId: input.invitationId,
          expiresAt: new Date("2026-11-22T00:00:00.000Z"),
        });
        throw new Error("resend failure");
      });
      const res = await postInvitation("/v1/access/invitations/resend", {
        communitySlug: "parish",
        invitationId: INVITATION_ID,
      });
      expect(res.status).toBe(500);
      const compensationLogs = logCalls.filter((c) => c.message === "compensation");
      expect(compensationLogs).toHaveLength(2);
      expect(compensationLogs[0]?.fields).toEqual({
        route: "invitations.resend",
        step: "close",
        errorClass: "Error",
        requestId: REQUEST_ID,
      });
      expect(compensationLogs[1]?.fields).toEqual({
        route: "invitations.resend",
        step: "void",
        errorClass: "TypeError",
        requestId: REQUEST_ID,
      });
      for (const call of compensationLogs) {
        expect(Object.keys(call.fields ?? {}).sort()).toEqual(
          ["errorClass", "requestId", "route", "step"].sort(),
        );
        expect(call.fields).not.toHaveProperty("message");
        expect(call.fields).not.toHaveProperty("sql");
        expect(call.fields).not.toHaveProperty("stack");
      }
    });

    it("resend does not compensate after a clean commit", async () => {
      access.resendInvitation.mockImplementationOnce(async (_tx, addresses, input) => {
        await addresses.refresh({
          invitationId: input.invitationId,
          expiresAt: new Date("2026-11-22T00:00:00.000Z"),
        });
        return {
          token: validSampleToken,
          expiresAt: new Date("2026-11-22T00:00:00.000Z"),
          code: SAMPLE_CODE,
        };
      });
      const res = await postInvitation("/v1/access/invitations/resend", {
        communitySlug: "parish",
        invitationId: INVITATION_ID,
      });
      expect(res.status).toBe(200);
      expect(identity.closeInvitationEmail).not.toHaveBeenCalled();
      expect(access.voidInvitationAfterMailFailure).not.toHaveBeenCalled();
      const compensationLogs = logCalls.filter((c) => c.message === "compensation");
      expect(compensationLogs).toHaveLength(0);
    });

    it("resend does not compensate when mail fails after a clean commit", async () => {
      access.resendInvitation.mockImplementationOnce(async (_tx, addresses, input) => {
        await addresses.refresh({
          invitationId: input.invitationId,
          expiresAt: new Date("2026-11-22T00:00:00.000Z"),
        });
        return {
          token: validSampleToken,
          expiresAt: new Date("2026-11-22T00:00:00.000Z"),
        };
      });
      mail.send = vi.fn(async () => {
        throw new Error("SES send rejected");
      });
      const res = await postInvitation("/v1/access/invitations/resend", {
        communitySlug: "parish",
        invitationId: INVITATION_ID,
      });
      expect(res.status).toBe(503);
      expect(identity.closeInvitationEmail).not.toHaveBeenCalled();
      expect(access.voidInvitationAfterMailFailure).toHaveBeenCalledTimes(1);
      const compensationLogs = logCalls.filter((c) => c.message === "compensation");
      expect(compensationLogs).toHaveLength(0);
    });
  });
});
