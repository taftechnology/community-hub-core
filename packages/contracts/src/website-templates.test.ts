import { describe, expect, it } from "vitest";

import {
  TEMPLATE_COVER_MAX_BYTES,
  TEMPLATE_FILE_MAX_BYTES,
  TEMPLATE_PIECE_BYTES,
  templatePieceCount,
} from "./website-template-limits.js";
import {
  opsWebsiteTemplatePieceBody,
  opsWebsiteTemplateStartBody,
  opsWebsiteTemplateUpdateBody,
} from "./website-templates.js";

const START = {
  name: "Synthetic template",
  fileName: "synthetic.zip",
  sizeBytes: 100,
  cover: null,
};
const ID = "0190a000-0000-7000-8000-000000000001";
const base64 = (bytes: number) => Buffer.alloc(bytes).toString("base64");

describe("website template contracts", () => {
  it("changes a template with a ticket: a new cover, no cover, or the one it has", () => {
    const body = { id: ID, ticketReference: "OPS-1234", name: " Parish " };
    expect(opsWebsiteTemplateUpdateBody.parse(body)).toEqual({ ...body, name: "Parish" });
    expect(opsWebsiteTemplateUpdateBody.parse({ ...body, cover: null }).cover).toBeNull();
    expect(opsWebsiteTemplateUpdateBody.parse({ ...body, cover: base64(9) }).cover).toBeTruthy();
    for (const over of [{ ticketReference: "no" }, { name: " " }, { fileName: "new.zip" }]) {
      expect(opsWebsiteTemplateUpdateBody.safeParse({ ...body, ...over }).success).toBe(false);
    }
  });

  it("takes a start with or without a cover, up to each limit", () => {
    const ok = (over: object) =>
      opsWebsiteTemplateStartBody.safeParse({ ...START, ...over }).success;
    expect(ok({})).toBe(true);
    expect(ok({ sizeBytes: TEMPLATE_FILE_MAX_BYTES })).toBe(true);
    expect(ok({ cover: base64(TEMPLATE_COVER_MAX_BYTES) })).toBe(true);
    expect(opsWebsiteTemplateStartBody.parse({ ...START, name: "  Parish " }).name).toBe("Parish");

    for (const over of [
      { name: "  " },
      { name: "a".repeat(81) },
      { fileName: "" },
      { sizeBytes: 0 },
      { sizeBytes: TEMPLATE_FILE_MAX_BYTES + 1 },
      { cover: "not base64!" },
      { cover: base64(TEMPLATE_COVER_MAX_BYTES + 3) },
      { extra: 1 },
    ]) {
      expect(ok(over), JSON.stringify(over).slice(0, 60)).toBe(false);
    }
  });

  it("takes a piece up to one mebibyte, and only the positions 64 MB can have", () => {
    expect(templatePieceCount(1)).toBe(1);
    expect(templatePieceCount(TEMPLATE_PIECE_BYTES + 1)).toBe(2);
    const ok = (position: number, bytes: string) =>
      opsWebsiteTemplatePieceBody.safeParse({ id: ID, position, bytes }).success;
    expect(ok(63, base64(TEMPLATE_PIECE_BYTES))).toBe(true);
    expect(ok(64, base64(1))).toBe(false);
    expect(ok(-1, base64(1))).toBe(false);
    expect(ok(0, base64(TEMPLATE_PIECE_BYTES + 3))).toBe(false);
    expect(ok(0, "")).toBe(false);
  });
});
