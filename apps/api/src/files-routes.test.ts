import { BillingReadOnly } from "@community-hub/billing";
import type { EntitlementSnapshot } from "@community-hub/entitlements-eval";
import { FileRejected, FilesError, PURPOSES } from "@community-hub/files";
import { withRequest } from "@community-hub/kernel";
import { beforeEach, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ readSession: vi.fn() }));
const tenancy = vi.hoisted(() => ({
  findCommunityBySlug: vi.fn(),
  isCommunitySuspended: vi.fn(async () => false),
}));
const access = vi.hoisted(() => ({ holdsPermission: vi.fn(), holdsAnyGrant: vi.fn() }));
const billing = vi.hoisted(() => ({ assertWritable: vi.fn() }));
const entitlements = vi.hoisted(() => ({ readSnapshot: vi.fn() }));
const db = vi.hoisted(() => ({
  withAppTransaction: vi.fn(),
  appendAuditEvent: vi.fn(async () => ({ id: "audit-1", seq: "1" })),
}));

vi.mock("@community-hub/identity", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/identity")>("@community-hub/identity");
  return { ...actual, readSession: identity.readSession };
});
vi.mock("@community-hub/tenancy", () => tenancy);
vi.mock("@community-hub/access", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/access")>("@community-hub/access");
  return {
    ...actual,
    holdsPermission: access.holdsPermission,
    holdsAnyGrant: access.holdsAnyGrant,
  };
});
vi.mock("@community-hub/billing", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/billing")>("@community-hub/billing");
  return { ...actual, assertWritable: billing.assertWritable };
});
vi.mock("@community-hub/entitlements", () => ({ readSnapshot: entitlements.readSnapshot }));
vi.mock("@community-hub/db", async () => {
  const actual = await vi.importActual<typeof import("@community-hub/db")>("@community-hub/db");
  return {
    ...actual,
    withAppTransaction: db.withAppTransaction,
    appendAuditEvent: db.appendAuditEvent,
  };
});

import { filesRoutes, type FilesRouteDeps } from "./files-routes.js";
import type { RouteContext } from "./gate.js";
import { FilesFailed } from "./files/s3-object-store.js";

const API_HOSTNAME = "au.api.example.test";
const REQUEST_ID = "77777777-7777-4777-8777-777777777777";
const USER = "00000000-0000-4000-8000-000000000002";
const ORG = "00000000-0000-4000-8000-000000000010";
const COMMUNITY = "00000000-0000-4000-8000-000000000020";
const UPLOAD = "00000000-0000-4000-8000-000000000030";
const SLUG = "parish-of-st-mary";
const FIXED_NOW = new Date("2026-12-06T12:00:00Z");
const TOKEN = "valid-token-example";
const UPLOADS = "/v1/files/uploads";
const COMPLETE = "/v1/files/uploads/complete";

const uploadBody = {
  communitySlug: SLUG,
  purpose: "bulletin_pdf",
  contentType: "application/pdf",
  size: 2048,
};
const completeBody = { communitySlug: SLUG, uploadId: UPLOAD };

function snapshot(overrides: Partial<EntitlementSnapshot> = {}): EntitlementSnapshot {
  return {
    organisationId: ORG,
    communityId: COMMUNITY,
    region: "au",
    planKey: "standard",
    loadedAt: FIXED_NOW,
    planEntitlements: [{ key: "module.engagement", limit: null }],
    addOnEntitlements: [],
    allocations: ["module.engagement"],
    toggles: [],
    overrides: [],
    flags: [],
    ...overrides,
  };
}

describe("files routes", () => {
  const service = {
    createUpload: vi.fn(),
    completeUpload: vi.fn(),
    uploadPurpose: vi.fn(),
  };

  function makeDeps(overrides: Partial<FilesRouteDeps> = {}): FilesRouteDeps {
    return {
      checkout: (_role, run) => run({} as never),
      kms: {} as FilesRouteDeps["kms"],
      keyArn: "synthetic",
      now: () => FIXED_NOW,
      apiHostname: API_HOSTNAME,
      log: () => undefined,
      guardLog: () => undefined,
      files: () => service,
      ...overrides,
    };
  }

  async function call(
    pathName: string,
    body: unknown,
    options: {
      authorization?: string;
      hostname?: string;
      contentType?: string;
      deps?: FilesRouteDeps;
    } = {},
  ): Promise<Response> {
    const deps = options.deps ?? makeDeps();
    const route = filesRoutes(deps).find((item) => item.pattern === pathName);
    if (route === undefined) {
      throw new Error(`Route not found: ${pathName}`);
    }
    const context: RouteContext = { pattern: route.pattern, billing: route.billing };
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
    return withRequest({ requestId: REQUEST_ID }, async () =>
      route.handle(
        new Request(`http://127.0.0.1${pathName}`, {
          method: "POST",
          headers,
          body: typeof body === "string" ? body : JSON.stringify(body),
        }),
        context,
      ),
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    identity.readSession.mockResolvedValue({ userId: USER });
    tenancy.findCommunityBySlug.mockResolvedValue({ id: COMMUNITY, organisationId: ORG });
    entitlements.readSnapshot.mockResolvedValue(snapshot());
    access.holdsPermission.mockResolvedValue(true);
    access.holdsAnyGrant.mockResolvedValue(true);
    billing.assertWritable.mockResolvedValue(undefined);
    db.withAppTransaction.mockImplementation((_sql, _scope, callback) => callback({} as never));
    service.createUpload.mockResolvedValue({
      uploadId: UPLOAD,
      post: { url: "https://bucket.invalid", fields: { key: "k" } },
    });
    service.completeUpload.mockResolvedValue("00000000-0000-4000-8000-000000000040");
    service.uploadPurpose.mockResolvedValue("bulletin_pdf");
  });

  it("registers the two routes as tenant writes, with the slug in the body and none in the path", () => {
    const routes = filesRoutes(makeDeps());
    expect(routes.map((r) => `${r.method} ${r.pattern}`)).toEqual([
      `POST ${UPLOADS}`,
      `POST ${COMPLETE}`,
    ]);
    for (const route of routes) {
      expect(route.surface).toBe("tenant");
      expect(route.billing).toBe("write");
      expect(route.largeBody).toBeUndefined();
    }
  });

  it("answers 503 files_unavailable when the files env is unset, before any session work", async () => {
    const response = await call(UPLOADS, uploadBody, { deps: makeDeps({ files: undefined }) });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "files_unavailable" });
    expect(identity.readSession).not.toHaveBeenCalled();
  });

  describe.each([UPLOADS, COMPLETE])("%s guards", (pathName) => {
    const body = pathName === UPLOADS ? uploadBody : completeBody;

    it("returns 404 for a foreign hostname", async () => {
      const response = await call(pathName, body, { hostname: "foreign.example.test" });
      expect(response.status).toBe(404);
      expect(identity.readSession).not.toHaveBeenCalled();
    });

    it("returns 415 for a body that is not JSON", async () => {
      const response = await call(pathName, JSON.stringify(body), { contentType: "text/plain" });
      expect(response.status).toBe(415);
      expect(service.createUpload).not.toHaveBeenCalled();
      expect(service.completeUpload).not.toHaveBeenCalled();
    });

    it("returns 400 for a body with an extra key or no slug", async () => {
      expect((await call(pathName, { ...body, extra: 1 })).status).toBe(400);
      const noSlug: Record<string, unknown> = { ...body };
      delete noSlug.communitySlug;
      expect((await call(pathName, noSlug)).status).toBe(400);
    });

    it("returns 401 without a bearer token and with an unknown session", async () => {
      expect((await call(pathName, body, { authorization: "" })).status).toBe(401);
      identity.readSession.mockResolvedValue(null);
      expect((await call(pathName, body)).status).toBe(401);
    });

    it("returns 403 when the community is unknown or module.engagement is off", async () => {
      tenancy.findCommunityBySlug.mockResolvedValue(null);
      expect((await call(pathName, body)).status).toBe(403);
      tenancy.findCommunityBySlug.mockResolvedValue({ id: COMMUNITY, organisationId: ORG });
      entitlements.readSnapshot.mockResolvedValue(
        snapshot({ planEntitlements: [], allocations: [] }),
      );
      expect((await call(pathName, body)).status).toBe(403);
      expect(service.createUpload).not.toHaveBeenCalled();
    });

    it("returns 402 when billing is read-only, as engagement writes do", async () => {
      billing.assertWritable.mockRejectedValue(new BillingReadOnly("read_only"));
      const response = await call(pathName, body);
      expect(response.status).toBe(402);
      expect(service.createUpload).not.toHaveBeenCalled();
      expect(service.completeUpload).not.toHaveBeenCalled();
    });

    it("returns 403 when the caller lacks bulletins.manage", async () => {
      access.holdsPermission.mockImplementation((_tx, _user, permission) =>
        Promise.resolve(permission !== "bulletins.manage"),
      );
      service.createUpload.mockRejectedValue(new FilesError("forbidden"));
      service.completeUpload.mockRejectedValue(new FilesError("forbidden"));
      const response = await call(pathName, body);
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("");
    });

    it("audits a permission denial once, with IDs only", async () => {
      access.holdsPermission.mockResolvedValue(false);
      service.createUpload.mockRejectedValue(new FilesError("forbidden"));
      service.completeUpload.mockRejectedValue(new FilesError("forbidden"));
      expect((await call(pathName, body)).status).toBe(403);
      expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
      const [, event] = db.appendAuditEvent.mock.calls[0] as unknown as [unknown, unknown];
      expect(event).toEqual({
        actorKind: "user",
        actorId: USER,
        action: "engagement.permission.denied",
        purpose: "engagement.permission.denied",
        targetIds: [ORG, COMMUNITY],
      });
      const text = JSON.stringify(event);
      expect(text).not.toContain("title");
      expect(text).not.toContain("uploads/");
    });

    it("writes no audit event for a call that is allowed", async () => {
      expect((await call(pathName, body)).status).toBe(200);
      expect(db.appendAuditEvent).not.toHaveBeenCalled();
    });
  });

  describe("create", () => {
    it("passes the caller's permissions and the input, and returns the presigned post", async () => {
      const response = await call(UPLOADS, uploadBody);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        uploadId: UPLOAD,
        url: "https://bucket.invalid",
        fields: { key: "k" },
        expiresAt: "2026-12-06T12:10:00.000Z",
      });
      expect(access.holdsPermission).toHaveBeenCalledWith(
        expect.anything(),
        USER,
        "bulletins.manage",
      );
      expect(access.holdsPermission).toHaveBeenCalledWith(
        expect.anything(),
        USER,
        "settings.manage",
      );
      expect(access.holdsPermission).toHaveBeenCalledWith(
        expect.anything(),
        USER,
        "certifications.manage",
      );
      expect(access.holdsPermission).toHaveBeenCalledWith(
        expect.anything(),
        USER,
        "records.manage",
      );
      expect(access.holdsPermission).toHaveBeenCalledWith(
        expect.anything(),
        USER,
        "volunteers.manage",
      );
      expect(access.holdsPermission).toHaveBeenCalledWith(
        expect.anything(),
        USER,
        "commerce.manage",
      );
      expect(access.holdsPermission).toHaveBeenCalledWith(expect.anything(), USER, "events.manage");
      expect(access.holdsPermission).toHaveBeenCalledWith(expect.anything(), USER, "people.manage");
      expect(service.createUpload).toHaveBeenCalledWith(
        { orgId: ORG, communityId: COMMUNITY },
        {
          userId: USER,
          permissions: [
            "bulletins.manage",
            "settings.manage",
            "events.manage",
            "people.manage",
            "people.restricted.read",
            "certifications.manage",
            "records.manage",
            "volunteers.manage",
            "commerce.manage",
          ],
        },
        { purpose: "bulletin_pdf", contentType: "application/pdf", size: 2048 },
      );
    });

    it("FU-55 never asks about a null permission, and passes none to the service", async () => {
      expect((await call(UPLOADS, uploadBody)).status).toBe(200);
      const asked = access.holdsPermission.mock.calls.map((call) => call[2]);
      expect(asked).not.toContain(null);
      expect(asked.every((permission) => typeof permission === "string")).toBe(true);
      const [, actor] = service.createUpload.mock.calls[0] as unknown as [
        unknown,
        { permissions: unknown[] },
      ];
      expect(actor.permissions).not.toContain(null);
    });

    it("FU-55 refuses form_attachment outright to a staff caller, audits it, and creates nothing", async () => {
      const response = await call(UPLOADS, {
        ...uploadBody,
        purpose: "form_attachment",
        contentType: "application/pdf",
      });
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("");
      expect(service.createUpload).not.toHaveBeenCalled();
      expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
      const [, event] = db.appendAuditEvent.mock.calls[0] as unknown as [
        unknown,
        { action: string; targetIds: string[] },
      ];
      expect(event.action).toBe("engagement.permission.denied");
      expect(JSON.stringify(event)).not.toContain("form_attachment");
    });

    it("returns 400 for input the service refuses", async () => {
      service.createUpload.mockRejectedValue(new FilesError("invalid_input"));
      expect((await call(UPLOADS, { ...uploadBody, size: 60_000_000 })).status).toBe(400);
    });

    it("returns 502 files_failed when the store fails, without a key or bucket in the body", async () => {
      service.createUpload.mockRejectedValue(new FilesFailed("timeout"));
      const response = await call(UPLOADS, uploadBody);
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({ error: "files_failed" });
    });
  });

  describe("complete", () => {
    it("returns the file id", async () => {
      const response = await call(COMPLETE, completeBody);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ fileId: "00000000-0000-4000-8000-000000000040" });
      expect(service.completeUpload).toHaveBeenCalledWith(
        { orgId: ORG, communityId: COMMUNITY },
        {
          userId: USER,
          permissions: [
            "bulletins.manage",
            "settings.manage",
            "events.manage",
            "people.manage",
            "people.restricted.read",
            "certifications.manage",
            "records.manage",
            "volunteers.manage",
            "commerce.manage",
          ],
        },
        UPLOAD,
      );
    });

    it.each([
      ["wrong_type", "type"],
      ["too_large", "size"],
      ["missing", "missing"],
      ["changed", "changed"],
    ] as const)("returns 422 file_rejected with the reason (%s)", async (reason, wire) => {
      service.completeUpload.mockRejectedValue(new FileRejected(reason));
      const response = await call(COMPLETE, completeBody);
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ error: "file_rejected", reason: wire });
    });

    it("FU-55 the complete route refuses form_attachment for a staff user, audited once, with no file name", async () => {
      // The complete body carries no purpose: the service refuses a user actor for a null-permission
      // purpose (its own requirePermission), and the route maps that refusal and audits it.
      service.completeUpload.mockRejectedValue(new FilesError("forbidden"));
      const response = await call(COMPLETE, completeBody);
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("");
      const [, actor] = service.completeUpload.mock.calls[0] as unknown as [
        unknown,
        { permissions: unknown[] },
      ];
      expect(actor.permissions).not.toContain(null);
      expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
      const [, event] = db.appendAuditEvent.mock.calls[0] as unknown as [
        unknown,
        { action: string; purpose: string; targetIds: string[] },
      ];
      expect(event).toEqual({
        actorKind: "user",
        actorId: USER,
        action: "engagement.permission.denied",
        purpose: "engagement.permission.denied",
        targetIds: [ORG, COMMUNITY],
      });
      const text = JSON.stringify(event);
      expect(text).not.toContain("form_attachment");
      expect(text).not.toContain("uploads/");
      expect(text).not.toMatch(/\.(pdf|png|jpe?g|docx?|xlsx?|csv|txt)\b/i);
    });

    it("returns 404 for an unknown upload and 502 when the store fails", async () => {
      service.completeUpload.mockRejectedValueOnce(new FilesError("not_found"));
      expect((await call(COMPLETE, completeBody)).status).toBe(404);
      service.completeUpload.mockRejectedValueOnce(new FilesError("store_failed"));
      const failed = await call(COMPLETE, completeBody);
      expect(failed.status).toBe(502);
      expect(await failed.json()).toEqual({ error: "files_failed" });
    });
  });

  describe("the module and the permissions of a purpose", () => {
    const photoBody = { ...uploadBody, purpose: "life_event_photo", contentType: "image/jpeg" };

    function only(
      key:
        | "module.engagement"
        | "people.households"
        | "module.records"
        | "module.volunteers"
        | "module.commerce",
    ): void {
      entitlements.readSnapshot.mockResolvedValue(
        snapshot({ planEntitlements: [{ key, limit: null }], allocations: [key] }),
      );
    }

    async function both(purpose: string): Promise<number[]> {
      service.uploadPurpose.mockResolvedValue(purpose);
      const started = await call(UPLOADS, { ...uploadBody, purpose });
      const done = await call(COMPLETE, completeBody);
      return [started.status, done.status];
    }

    it("asks for Family Records, not Engagement, for a life event photo", async () => {
      only("people.households");
      expect(await both("life_event_photo")).toEqual([200, 200]);
      expect(service.uploadPurpose).toHaveBeenCalledWith(
        { orgId: ORG, communityId: COMMUNITY },
        UPLOAD,
      );
      only("module.engagement");
      service.createUpload.mockClear();
      service.completeUpload.mockClear();
      expect(await both("life_event_photo")).toEqual([403, 403]);
      expect(service.createUpload).not.toHaveBeenCalled();
      expect(service.completeUpload).not.toHaveBeenCalled();
    });

    it("asks for Records, not Engagement, for a record document, and audits a refusal as Records", async () => {
      only("module.records");
      expect(await both("record_document")).toEqual([200, 200]);
      only("module.engagement");
      service.createUpload.mockClear();
      service.completeUpload.mockClear();
      expect(await both("record_document")).toEqual([403, 403]);
      expect(service.createUpload).not.toHaveBeenCalled();
      expect(service.completeUpload).not.toHaveBeenCalled();

      only("module.records");
      db.appendAuditEvent.mockClear();
      service.createUpload.mockRejectedValue(new FilesError("forbidden"));
      expect((await call(UPLOADS, { ...uploadBody, purpose: "record_document" })).status).toBe(403);
      expect(db.appendAuditEvent).toHaveBeenCalledWith(expect.anything(), {
        actorKind: "user",
        actorId: USER,
        action: "records.permission.denied",
        purpose: "records.permission.denied",
        targetIds: [ORG, COMMUNITY],
      });
    });

    it("asks for Volunteers for a volunteer document, and audits a refusal as Volunteers", async () => {
      only("module.volunteers");
      expect(await both("volunteer_document")).toEqual([200, 200]);
      only("module.records");
      service.createUpload.mockClear();
      service.completeUpload.mockClear();
      expect(await both("volunteer_document")).toEqual([403, 403]);
      expect(service.createUpload).not.toHaveBeenCalled();
      expect(service.completeUpload).not.toHaveBeenCalled();

      only("module.volunteers");
      db.appendAuditEvent.mockClear();
      service.createUpload.mockRejectedValue(new FilesError("forbidden"));
      expect((await call(UPLOADS, { ...uploadBody, purpose: "volunteer_document" })).status).toBe(
        403,
      );
      expect(db.appendAuditEvent).toHaveBeenCalledWith(expect.anything(), {
        actorKind: "user",
        actorId: USER,
        action: "volunteers.permission.denied",
        purpose: "volunteers.permission.denied",
        targetIds: [ORG, COMMUNITY],
      });
    });

    it("asks for Commerce for a product picture, and audits a refusal as Commerce", async () => {
      only("module.commerce");
      expect(await both("product_picture")).toEqual([200, 200]);
      only("module.engagement");
      service.createUpload.mockClear();
      service.completeUpload.mockClear();
      expect(await both("product_picture")).toEqual([403, 403]);
      expect(service.createUpload).not.toHaveBeenCalled();
      expect(service.completeUpload).not.toHaveBeenCalled();

      only("module.commerce");
      db.appendAuditEvent.mockClear();
      service.createUpload.mockRejectedValue(new FilesError("forbidden"));
      expect((await call(UPLOADS, { ...uploadBody, purpose: "product_picture" })).status).toBe(403);
      expect(db.appendAuditEvent).toHaveBeenCalledWith(expect.anything(), {
        actorKind: "user",
        actorId: USER,
        action: "commerce.permission.denied",
        purpose: "commerce.permission.denied",
        targetIds: [ORG, COMMUNITY],
      });
    });

    it.each(
      Object.keys(PURPOSES).filter(
        (purpose) =>
          purpose !== "life_event_photo" &&
          purpose !== "record_document" &&
          purpose !== "volunteer_document" &&
          purpose !== "product_picture",
      ),
    )("keeps the Engagement check for %s on both routes", async (purpose) => {
      only("people.households");
      expect(await both(purpose)).toEqual([403, 403]);
      expect(service.createUpload).not.toHaveBeenCalled();
      expect(service.completeUpload).not.toHaveBeenCalled();
    });

    it("answers an upload id that is not there under the Engagement rules, as before", async () => {
      service.uploadPurpose.mockResolvedValue(null);
      service.completeUpload.mockRejectedValue(new FilesError("not_found"));
      expect((await call(COMPLETE, completeBody)).status).toBe(404);
      only("people.households");
      expect((await call(COMPLETE, completeBody)).status).toBe(403);
    });

    it("looks up no purpose before the session and the community are known", async () => {
      identity.readSession.mockResolvedValue(null);
      expect((await call(COMPLETE, completeBody)).status).toBe(401);
      identity.readSession.mockResolvedValue({ userId: USER });
      tenancy.findCommunityBySlug.mockResolvedValue(null);
      expect((await call(COMPLETE, completeBody)).status).toBe(403);
      expect(service.uploadPurpose).not.toHaveBeenCalled();
    });

    it("audits a refused life event photo as a people denial, on both routes", async () => {
      only("people.households");
      service.uploadPurpose.mockResolvedValue("life_event_photo");
      service.createUpload.mockRejectedValue(new FilesError("forbidden"));
      service.completeUpload.mockRejectedValue(new FilesError("forbidden"));
      expect((await call(UPLOADS, photoBody)).status).toBe(403);
      expect((await call(COMPLETE, completeBody)).status).toBe(403);
      const events = db.appendAuditEvent.mock.calls.map(
        (made) => (made as unknown as [unknown, unknown])[1],
      );
      const denial = {
        actorKind: "user",
        actorId: USER,
        action: "people.permission.denied",
        purpose: "people.permission.denied",
        targetIds: [ORG, COMMUNITY],
      };
      expect(events).toEqual([denial, denial]);
    });
  });
});
