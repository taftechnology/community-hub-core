import { beforeEach, describe, expect, it, vi } from "vitest";

import type { KmsPort } from "@community-hub/crypto";
import { readOperatorSession, recordPlatformOperatorEvent } from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import * as tenancy from "@community-hub/tenancy";
import type { WebsiteTemplates } from "@community-hub/website-jellycube";

import type { DeferredJob } from "./deferred.js";
import type { OpsGuardDeps } from "./ops-guard.js";
import { DEFAULT_OPS_PERMISSIONS } from "./ops-routes.js";
import {
  opsWebsiteTemplateRoutes,
  type OpsWebsiteTemplateDeps,
} from "./ops-website-template-routes.js";

vi.mock("@community-hub/identity", async (importOriginal) => ({
  ...(await importOriginal()),
  readOperatorSession: vi.fn(),
  recordPlatformOperatorEvent: vi.fn(),
}));
vi.mock("@community-hub/tenancy", async (importOriginal) => ({
  ...(await importOriginal()),
  addWebsiteTemplate: vi.fn(),
  claimWebsiteTemplate: vi.fn(),
  deleteWebsiteTemplate: vi.fn(),
  findWebsiteTemplate: vi.fn(),
  isWebsiteTemplateBusy: vi.fn(),
  listWebsiteTemplates: vi.fn(),
  markWebsiteTemplateChecking: vi.fn(),
  markWebsiteTemplateFailed: vi.fn(),
  markWebsiteTemplateReady: vi.fn(),
  readWebsiteTemplateCover: vi.fn(),
  readWebsiteTemplateFile: vi.fn(),
  saveWebsiteTemplatePiece: vi.fn(),
  sweepWebsiteTemplates: vi.fn(),
  updateWebsiteTemplate: vi.fn(),
}));

const db = vi.mocked(tenancy);
const mSession = vi.mocked(readOperatorSession);
const mEvent = vi.mocked(recordPlatformOperatorEvent);

const HOST = "ops.example.test";
const OPERATOR = "11111111-1111-4111-8111-111111111111";
const REQUEST_ID = "44444444-4444-4444-8444-444444444444";
const ID = "0190a000-0000-7000-8000-000000000001";
const EVENT_ID = "0190a000-0000-7000-8000-0000000000ee";
const NOW = new Date("2026-12-31T00:00:00.000Z");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]);
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 1]);
const BASE = "/v1/ops/website-templates";

const START = {
  name: "Synthetic template",
  fileName: "synthetic.zip",
  sizeBytes: ZIP.byteLength,
  cover: JPEG.toString("base64"),
};
const UPDATE = { id: ID, ticketReference: "OPS-1234", name: "Chapel" };
const PIECE = { id: ID, position: 0, bytes: ZIP.toString("base64") };

const upload = vi.fn<WebsiteTemplates["upload"]>();
const read = vi.fn<WebsiteTemplates["read"]>();
const rename = vi.fn<WebsiteTemplates["rename"]>();
const remove = vi.fn<WebsiteTemplates["remove"]>();
let provider: WebsiteTemplates | undefined;
let jobs: DeferredJob[] = [];
let logged: string[] = [];

async function call(name: string, body: unknown, origin = `https://${HOST}`) {
  const checkout = (_role: string, run: (sql: never) => Promise<unknown>) => run({} as never);
  const deps = {
    checkout,
    now: () => NOW,
    log: (message: string) => logged.push(message),
    provider,
    background: { run: (job: DeferredJob) => jobs.push(job) },
  } as unknown as OpsWebsiteTemplateDeps;
  const guard: OpsGuardDeps = {
    checkout: checkout as never,
    kms: {} as KmsPort,
    keyArn: "arn:aws:kms:ap-southeast-2:123456789012:key/mrk-0",
    now: () => NOW,
    opsHostname: HOST,
    permissions: DEFAULT_OPS_PERMISSIONS,
  };
  const pattern = `${BASE}/${name}`;
  const route = opsWebsiteTemplateRoutes(deps, guard).find((r) => r.pattern === pattern);
  if (route === undefined) throw new Error(`route ${pattern} is not registered`);
  const request = new Request(`https://${HOST}${pattern}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: "__Host-ops_at=t", origin },
    body: JSON.stringify(body),
  });
  const response = await withRequest({ requestId: REQUEST_ID }, () =>
    Promise.resolve(route.handle(request, { billing: route.billing, pattern })),
  );
  const text = await response.text();
  return { status: response.status, body: text === "" ? undefined : JSON.parse(text) };
}

function signedInAs(role: string) {
  mSession.mockResolvedValue({ userId: OPERATOR, roles: [role] } as never);
}

const row = (over: Partial<tenancy.WebsiteTemplateRow> = {}): tenancy.WebsiteTemplateRow => ({
  id: ID,
  name: "Synthetic template",
  fileName: "synthetic.zip",
  state: "checking",
  problem: null,
  detail: null,
  providerTemplateId: "template-1",
  hasCover: true,
  createdAt: NOW,
  updatedAt: NOW,
  ...over,
});

beforeEach(() => {
  vi.resetAllMocks();
  provider = { upload, read, rename, remove };
  rename.mockResolvedValue({ ok: true, value: null });
  remove.mockResolvedValue({ ok: true, value: null });
  db.findWebsiteTemplate.mockResolvedValue({
    name: "Synthetic template",
    state: "ready",
    providerTemplateId: "template-1",
  });
  jobs = [];
  logged = [];
  signedInAs("platform_admin");
  mEvent.mockResolvedValue(EVENT_ID);
  db.listWebsiteTemplates.mockResolvedValue([]);
  db.isWebsiteTemplateBusy.mockResolvedValue(false);
  db.saveWebsiteTemplatePiece.mockResolvedValue("saved");
  db.claimWebsiteTemplate.mockResolvedValue({
    result: "claimed",
    name: "Synthetic template",
    sizeBytes: ZIP.byteLength,
  });
  db.readWebsiteTemplateFile.mockResolvedValue(ZIP);
});

describe("ops website template routes", () => {
  it("lets support read and not write, keeps security out, and wants the console's origin", async () => {
    signedInAs("platform_support");
    expect((await call("list", {})).status).toBe(200);
    expect((await call("start", START)).status).toBe(403);
    expect((await call("piece", PIECE)).status).toBe(403);
    expect((await call("finish", { id: ID })).status).toBe(403);
    expect((await call("update", UPDATE)).status).toBe(403);
    expect((await call("delete", { id: ID })).status).toBe(403);

    signedInAs("platform_security");
    expect((await call("list", {})).status).toBe(403);
    expect((await call("cover", { id: ID })).status).toBe(403);

    signedInAs("platform_admin");
    expect((await call("start", START, "https://elsewhere.example.test")).status).toBe(403);
    expect(mEvent).not.toHaveBeenCalled();
    expect(db.addWebsiteTemplate).not.toHaveBeenCalled();
    expect(db.saveWebsiteTemplatePiece).not.toHaveBeenCalled();
  });

  it("records who uploads before it adds the template", async () => {
    const answer = await call("start", START);
    expect(answer.status).toBe(201);
    expect(mEvent.mock.calls[0]?.[1]).toEqual({
      operatorUserId: OPERATOR,
      action: "website_template_upload",
      requestId: REQUEST_ID,
      now: NOW,
    });
    expect(db.addWebsiteTemplate.mock.calls[0]?.[1]).toEqual({
      id: answer.body.id,
      name: "Synthetic template",
      fileName: "synthetic.zip",
      sizeBytes: ZIP.byteLength,
      cover: JPEG,
      operatorEventId: EVENT_ID,
      now: NOW,
    });
    expect(mEvent.mock.invocationCallOrder[0]).toBeLessThan(
      db.addWebsiteTemplate.mock.invocationCallOrder[0]!,
    );

    mEvent.mockRejectedValue(new Error("synthetic"));
    db.addWebsiteTemplate.mockClear();
    expect((await call("start", START)).status).toBe(503);
    expect(db.addWebsiteTemplate).not.toHaveBeenCalled();
    expect(logged).toEqual([`ops_website_template_failed:${BASE}/start`]);
  });

  it("starts nothing for a cover that is no JPEG, while one is being checked, or with no Jellycube", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    expect(await call("start", { ...START, cover: png })).toEqual({
      status: 400,
      body: { error: "cover_invalid" },
    });
    db.isWebsiteTemplateBusy.mockResolvedValue(true);
    expect(await call("start", START)).toEqual({ status: 409, body: { error: "busy" } });
    provider = undefined;
    expect(await call("start", START)).toEqual({ status: 503, body: { error: "not_set_up" } });
    expect((await call("list", {})).body).toEqual({ setUp: false, templates: [] });
    expect((await call("start", { ...START, name: " " })).status).toBe(400);
    expect(mEvent).not.toHaveBeenCalled();
    expect(db.addWebsiteTemplate).not.toHaveBeenCalled();
  });

  it("saves pieces, and refuses a file that is no zip", async () => {
    expect((await call("piece", PIECE)).status).toBe(204);
    expect(db.saveWebsiteTemplatePiece.mock.calls[0]?.[1]).toMatchObject({
      id: ID,
      position: 0,
      bytes: ZIP,
    });
    const text = Buffer.from("hello").toString("base64");
    expect(await call("piece", { ...PIECE, bytes: text })).toEqual({
      status: 400,
      body: { error: "file_invalid" },
    });
    expect((await call("piece", { ...PIECE, position: 1, bytes: text })).status).toBe(204);
    db.saveWebsiteTemplatePiece.mockResolvedValue("wrong_size");
    expect((await call("piece", PIECE)).status).toBe(400);
    db.saveWebsiteTemplatePiece.mockResolvedValue("not_found");
    expect((await call("piece", PIECE)).status).toBe(404);
  });

  it("answers finish at once, then sends the file and keeps Jellycube's id", async () => {
    upload.mockResolvedValue({ ok: true, value: { templateId: "template-1" } });
    expect((await call("finish", { id: ID })).status).toBe(204);
    expect(upload).not.toHaveBeenCalled();
    expect(jobs).toHaveLength(1);
    await jobs[0]!();
    expect(upload).toHaveBeenCalledWith({ name: "Synthetic template", archive: ZIP });
    expect(db.markWebsiteTemplateChecking.mock.calls[0]?.[1]).toEqual({
      id: ID,
      providerTemplateId: "template-1",
      now: NOW,
    });
  });

  it("keeps the reason when Jellycube refuses the file", async () => {
    upload.mockResolvedValue({
      ok: false,
      refusal: "refused",
      detail: "The index page is missing.",
      errorCode: "BAD_REQUEST",
    });
    await call("finish", { id: ID });
    await jobs[0]!();
    expect(db.markWebsiteTemplateFailed.mock.calls[0]?.[1]).toEqual({
      id: ID,
      problem: "refused",
      detail: "The index page is missing.",
      now: NOW,
    });
    expect(logged).toEqual(["ops_website_template_send_failed:BAD_REQUEST"]);
  });

  it("sends a template once, however often finish is called", async () => {
    for (const [result, status] of [
      ["already", 204],
      ["busy", 409],
      ["incomplete", 400],
      ["not_found", 404],
    ] as const) {
      db.claimWebsiteTemplate.mockResolvedValue({ result });
      expect((await call("finish", { id: ID })).status, result).toBe(status);
    }
    expect(jobs).toHaveLength(0);
  });

  it("asks Jellycube only about templates it is checking, and shows no Jellycube id", async () => {
    db.listWebsiteTemplates.mockResolvedValue([
      row(),
      row({ id: "0190a000-0000-7000-8000-000000000002", state: "ready", providerTemplateId: "b" }),
      row({
        id: "0190a000-0000-7000-8000-000000000003",
        state: "sending",
        providerTemplateId: null,
      }),
    ]);
    read.mockResolvedValue({ ok: true, value: { state: "ready", detail: null } });
    const answer = await call("list", {});
    expect(read.mock.calls).toEqual([["template-1"]]);
    expect(db.markWebsiteTemplateReady.mock.calls[0]?.[1]).toEqual({ id: ID, now: NOW });
    expect(answer.body.setUp).toBe(true);
    expect(answer.body.templates).toHaveLength(3);
    expect(answer.body.templates[0]).toEqual({
      id: ID,
      name: "Synthetic template",
      fileName: "synthetic.zip",
      state: "checking",
      problem: null,
      detail: null,
      hasCover: true,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    });
  });

  it("fails a template whose check failed or that Jellycube lost, and waits when it is down", async () => {
    db.listWebsiteTemplates.mockResolvedValue([row()]);
    read.mockResolvedValue({ ok: true, value: { state: "failed", detail: "Build failed." } });
    await call("list", {});
    read.mockResolvedValue({ ok: true, value: null });
    await call("list", {});
    expect(db.markWebsiteTemplateFailed.mock.calls.map(([, input]) => input)).toEqual([
      { id: ID, problem: "check_failed", detail: "Build failed.", now: NOW },
      { id: ID, problem: "refused", detail: null, now: NOW },
    ]);

    db.markWebsiteTemplateFailed.mockClear();
    read.mockResolvedValue({ ok: false, refusal: "unreachable", detail: null });
    expect((await call("list", {})).status).toBe(200);
    expect(db.markWebsiteTemplateFailed).not.toHaveBeenCalled();
    expect(db.markWebsiteTemplateReady).not.toHaveBeenCalled();
  });

  it("changes the name in Jellycube and here, with the ticket, and leaves a cover it isn't given", async () => {
    expect((await call("update", UPDATE)).status).toBe(204);
    expect(mEvent.mock.calls[0]?.[1]).toEqual({
      operatorUserId: OPERATOR,
      action: "website_template_update",
      ticketReference: "OPS-1234",
      requestId: REQUEST_ID,
      now: NOW,
    });
    expect(rename.mock.calls).toEqual([["template-1", "Chapel"]]);
    expect(db.updateWebsiteTemplate.mock.calls[0]?.[1]).toEqual({
      id: ID,
      name: "Chapel",
      cover: undefined,
      now: NOW,
    });

    // Only the cover changes: Jellycube has nothing to do.
    const same = { ...UPDATE, name: "Synthetic template" };
    await call("update", { ...same, cover: JPEG.toString("base64") });
    await call("update", { ...same, cover: null });
    expect(rename).toHaveBeenCalledOnce();
    expect(db.updateWebsiteTemplate.mock.calls.slice(1).map(([, input]) => input.cover)).toEqual([
      JPEG,
      null,
    ]);
    expect(await call("update", { ...same, cover: ZIP.toString("base64") })).toEqual({
      status: 400,
      body: { error: "cover_invalid" },
    });
    expect((await call("update", { ...UPDATE, ticketReference: "" })).status).toBe(400);
  });

  it("deletes a template in Jellycube, then here", async () => {
    expect((await call("delete", { id: ID })).status).toBe(204);
    expect(mEvent.mock.calls[0]?.[1]).toEqual({
      operatorUserId: OPERATOR,
      action: "website_template_delete",
      requestId: REQUEST_ID,
      now: NOW,
    });
    expect(remove.mock.calls).toEqual([["template-1"]]);
    expect(db.deleteWebsiteTemplate.mock.calls[0]?.[1]).toBe(ID);

    // Jellycube never took this one.
    db.findWebsiteTemplate.mockResolvedValue({
      name: "Synthetic template",
      state: "failed",
      providerTemplateId: null,
    });
    expect((await call("delete", { id: ID })).status).toBe(204);
    expect(remove).toHaveBeenCalledOnce();
    expect(db.deleteWebsiteTemplate).toHaveBeenCalledTimes(2);
  });

  it("changes nothing here when Jellycube does not answer", async () => {
    const down = { ok: false, refusal: "unreachable", detail: null } as const;
    rename.mockResolvedValue({ ...down, errorCode: "INTERNAL_ERROR" });
    remove.mockResolvedValue(down);
    const unreachable = { status: 503, body: { error: "unreachable" } };
    expect(await call("update", UPDATE)).toEqual(unreachable);
    expect(await call("delete", { id: ID })).toEqual(unreachable);
    expect(db.updateWebsiteTemplate).not.toHaveBeenCalled();
    expect(db.deleteWebsiteTemplate).not.toHaveBeenCalled();
    expect(logged).toEqual([
      "ops_website_template_rename_failed:INTERNAL_ERROR",
      "ops_website_template_delete_failed:NO_ANSWER",
    ]);
  });

  it("neither changes nor deletes one that is being checked, is gone, or with no Jellycube", async () => {
    const both = async () => [
      (await call("update", UPDATE)).body,
      (await call("delete", { id: ID })).body,
    ];
    const answers = (error: string) => [{ error }, { error }];
    db.findWebsiteTemplate.mockResolvedValue({
      name: "Synthetic template",
      state: "checking",
      providerTemplateId: "template-1",
    });
    expect(await both()).toEqual(answers("busy"));
    db.findWebsiteTemplate.mockResolvedValue(null);
    expect(await both()).toEqual(answers("not_found"));
    provider = undefined;
    expect(await both()).toEqual(answers("not_set_up"));
    expect(mEvent).not.toHaveBeenCalled();
  });

  it("gives a cover back as it was, or 404", async () => {
    db.readWebsiteTemplateCover.mockResolvedValue(JPEG);
    expect(await call("cover", { id: ID })).toEqual({
      status: 200,
      body: { cover: JPEG.toString("base64") },
    });
    db.readWebsiteTemplateCover.mockResolvedValue(null);
    expect((await call("cover", { id: ID })).status).toBe(404);
  });
});
