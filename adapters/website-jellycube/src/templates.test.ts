import { describe, expect, it } from "vitest";

import { createWebsiteTemplates } from "./templates.js";
import { TEST_KEYS } from "./testing.js";

const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);

/** The calls against one prepared answer. */
function against(status: number, body: unknown) {
  const sent: { method: string; url: URL; headers: Headers; body: Uint8Array }[] = [];
  const templates = createWebsiteTemplates({
    keys: TEST_KEYS,
    publicUrl: "https://api.example.test",
    fetch: async (input, init) => {
      const request = new Request(input, init);
      sent.push({
        method: request.method,
        url: new URL(request.url),
        headers: request.headers,
        body: new Uint8Array(await request.arrayBuffer()),
      });
      return Response.json(body, { status });
    },
  });
  return { templates, sent };
}

const problem = (status: number, code: string, detail?: string) =>
  against(status, { title: "Synthetic title", status, code, ...(detail && { detail }) });

const template = (over: object = {}) => ({
  templateId: "template-1",
  name: "Parish",
  description: "",
  status: "checking",
  failedRoutes: [],
  error: null,
  createdAt: 1,
  ...over,
});

describe("createWebsiteTemplates", () => {
  it("sends the zip as it is, with the template's name", async () => {
    const { templates, sent } = against(202, { templateId: "template-1", status: "checking" });
    expect(await templates.upload({ name: "St Anne & friends", archive: ZIP })).toEqual({
      ok: true,
      value: { templateId: "template-1" },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.method).toBe("POST");
    expect(sent[0]?.url.searchParams.get("name")).toBe("St Anne & friends");
    expect(sent[0]?.headers.get("content-type")).toBe("application/zip");
    expect(sent[0]?.body).toEqual(ZIP);
  });

  it("passes on what Jellycube says is wrong with the file", async () => {
    const { templates } = problem(422, "bad_request", "src/pages/index.astro is missing");
    expect(await templates.upload({ name: "Parish", archive: ZIP })).toEqual({
      ok: false,
      refusal: "refused",
      detail: "src/pages/index.astro is missing",
      errorCode: "BAD_REQUEST",
    });
  });

  it("blames the file for nothing that is ours or Jellycube's to mend", async () => {
    for (const [status, code] of [
      [401, "signature_invalid"],
      [403, "host_suspended"],
      [500, "internal_error"],
    ] as const) {
      const answer = await problem(status, code, "x").templates.upload({ name: "P", archive: ZIP });
      expect(answer).toMatchObject({ ok: false, refusal: "unreachable", detail: null });
    }
    const down = createWebsiteTemplates({
      keys: TEST_KEYS,
      publicUrl: "https://api.example.test",
      fetch: () => Promise.reject(new TypeError("down")),
    });
    expect(await down.read("template-1")).toMatchObject({ ok: false, refusal: "unreachable" });
  });

  it("reads the check: running, ready, or failed with its reason", async () => {
    const read = (over: object) => against(200, template(over)).templates.read("template-1");
    expect(await read({})).toEqual({ ok: true, value: { state: "checking", detail: null } });
    expect(await read({ status: "ready" })).toEqual({
      ok: true,
      value: { state: "ready", detail: null },
    });
    expect(await read({ status: "failed", error: "The build failed." })).toEqual({
      ok: true,
      value: { state: "failed", detail: "The build failed." },
    });
    expect(await read({ status: "failed", failedRoutes: ["/", "/events"] })).toEqual({
      ok: true,
      value: { state: "failed", detail: "Pages that failed: /, /events" },
    });
  });

  it("answers null for a template Jellycube no longer holds", async () => {
    expect(await problem(404, "site_not_found").templates.read("template-1")).toEqual({
      ok: true,
      value: null,
    });
  });

  it("renames and deletes one template, and is content when it is already gone", async () => {
    const renamed = against(200, template({ name: "Chapel" }));
    expect(await renamed.templates.rename("template-1", "Chapel")).toEqual({
      ok: true,
      value: null,
    });
    expect(renamed.sent[0]?.method).toBe("PATCH");
    expect(renamed.sent[0]?.url.pathname).toMatch(/\/templates\/template-1$/);
    expect(JSON.parse(new TextDecoder().decode(renamed.sent[0]?.body))).toEqual({ name: "Chapel" });

    const gone = problem(404, "site_not_found");
    expect(await gone.templates.remove("template-1")).toEqual({ ok: true, value: null });
    expect(gone.sent[0]?.method).toBe("DELETE");
    expect(await gone.templates.rename("template-1", "Chapel")).toEqual({ ok: true, value: null });
    expect(await problem(409, "conflict").templates.remove("template-1")).toMatchObject({
      ok: false,
      refusal: "refused",
      errorCode: "CONFLICT",
    });
  });
});
