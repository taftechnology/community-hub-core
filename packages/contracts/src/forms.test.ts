import { describe, expect, it } from "vitest";

import {
  FORM_FIELD_TYPES,
  FORM_UPLOAD_CONTENT_TYPES,
  FORM_UPLOAD_MAX_BYTES,
  formDetailJson,
  formSubmitBody,
  formVisibleWhen,
  formSubmitResponse,
  publicFormField,
  publicFormSchema,
  publicFormSchemaQuery,
  publicFormUploadRequest,
  publicFormUploadResponse,
} from "./forms.js";

const community = "00000000-0000-4000-8000-0000000000aa";
const token = "00000000-0000-4000-8000-0000000000bb";
const fieldKey = "00000000-0000-4000-8000-000000000001";

const goodBody = {
  community,
  form: "contact",
  version: 3,
  token,
  turnstile_token: "synthetic-token",
  under_18: false,
  answers: { [fieldKey]: "hello" },
};

describe("formSubmitBody", () => {
  it("accepts a well-formed body", () => {
    expect(formSubmitBody.parse(goodBody)).toEqual(goodBody);
  });

  it("refuses an unknown key", () => {
    expect(formSubmitBody.safeParse({ ...goodBody, extra: 1 }).success).toBe(false);
  });

  it.each([
    ["community not a uuid", { community: "nope" }],
    ["slug with capitals", { form: "Contact" }],
    ["slug over 80", { form: "a".repeat(81) }],
    ["version zero", { version: 0 }],
    ["version a string", { version: "3" }],
    ["token not a uuid", { token: "abc" }],
    ["empty turnstile token", { turnstile_token: "" }],
    ["turnstile token over 2048", { turnstile_token: "a".repeat(2049) }],
    ["under_18 a string", { under_18: "false" }],
    ["answers an array", { answers: [] }],
    ["answers missing", { answers: undefined }],
  ])("refuses %s", (_name, over) => {
    expect(formSubmitBody.safeParse({ ...goodBody, ...over }).success).toBe(false);
  });

  it("requires under_18 to be present, so a missing one is a bare 400 at the gate", () => {
    const rest: Record<string, unknown> = { ...goodBody };
    delete rest["under_18"];
    expect(formSubmitBody.safeParse(rest).success).toBe(false);
  });
});

describe("formSubmitResponse", () => {
  it("is a reference and nothing else", () => {
    expect(formSubmitResponse.parse({ reference: "20261215-K7QX2M" })).toEqual({
      reference: "20261215-K7QX2M",
    });
    expect(formSubmitResponse.safeParse({ reference: "20261215-K7QX2M", id: "x" }).success).toBe(
      false,
    );
    expect(formSubmitResponse.safeParse({ reference: "20261215-k7qx2m" }).success).toBe(false);
    expect(formSubmitResponse.safeParse({ reference: "20261215-K7QX2I" }).success).toBe(false);
  });
});

describe("publicFormSchemaQuery", () => {
  it("takes a community uuid and a slug", () => {
    expect(publicFormSchemaQuery.safeParse({ community, form: "contact" }).success).toBe(true);
    expect(
      publicFormSchemaQuery.safeParse({ community, form: "contact", extra: "x" }).success,
    ).toBe(false);
    expect(publicFormSchemaQuery.safeParse({ community: "x", form: "contact" }).success).toBe(
      false,
    );
  });
});

describe("publicFormSchema", () => {
  const item = { key: fieldKey, type: "text", label: "Question", required: true, width: "full" };
  const schema = {
    form: { slug: "contact", title: "Contact Us", description: null },
    version: 1,
    schema_version: 2,
    asks_under_18: true,
    confirmation_message: "Thanks.",
    fields: [
      item,
      {
        key: "00000000-0000-4000-8000-000000000002",
        type: "section",
        label: "Group",
        required: false,
        width: "full",
        layout: { columns: 2, tabletColumns: 2, mobileColumns: 1, direction: "row" },
        fields: [item],
      },
    ],
  };

  it("accepts the projection, including a section that holds fields", () => {
    expect(publicFormSchema.safeParse(schema).success).toBe(true);
  });

  it("pin 85: refuses a field that carries a classification, a mapping or a dateKind", () => {
    for (const extra of [
      { classification: "restricted" },
      { mapping: "email" },
      { dateKind: "date_of_birth" },
    ]) {
      expect(publicFormField.safeParse({ ...item, ...extra }).success).toBe(false);
    }
  });

  it("FU-18 needs schema_version 2 and takes visible_when on any element", () => {
    expect(publicFormSchema.safeParse({ ...schema, schema_version: 1 }).success).toBe(false);
    expect(publicFormSchema.safeParse({ ...schema, schema_version: undefined }).success).toBe(
      false,
    );
    expect(
      publicFormField.safeParse({
        ...item,
        visible_when: { field: fieldKey, operator: "equals", values: ["a"] },
      }).success,
    ).toBe(true);
    expect(
      publicFormField.safeParse({
        ...item,
        visible_when: { field: fieldKey, operator: "equals", values: ["a"], mapping: "email" },
      }).success,
    ).toBe(false);
  });

  it("FU-79 the file item takes accept and max_bytes, and refuses any other extra key", () => {
    const file = { ...item, type: "file", accept: [".pdf"], max_bytes: 10_485_760 };
    expect(publicFormField.safeParse(file).success).toBe(true);
    for (const extra of [{ bucket: "uploads" }, { object_key: "k" }, { policy: "p" }]) {
      expect(publicFormField.safeParse({ ...file, ...extra }).success).toBe(false);
    }
  });

  it("refuses recipients, settings or any other key at the top", () => {
    expect(publicFormSchema.safeParse({ ...schema, recipients: [] }).success).toBe(false);
    expect(publicFormSchema.safeParse({ ...schema, asks_under_18: false }).success).toBe(false);
  });

  it("lists the fourteen field types, the file field among them", () => {
    expect(FORM_FIELD_TYPES).toHaveLength(14);
    expect(FORM_FIELD_TYPES).toContain("file");
  });
});

describe("formVisibleWhen", () => {
  const good = { field: fieldKey, operator: "equals", values: ["red"] };

  it("accepts the rule shape of spec B", () => {
    expect(formVisibleWhen.parse(good)).toEqual(good);
    expect(
      formVisibleWhen.safeParse({ ...good, operator: "includes", values: ["a", "b"] }).success,
    ).toBe(true);
  });

  it.each([
    ["an extra key", { extra: 1 }],
    ["a bad operator", { operator: "contains" }],
    ["no values", { values: [] }],
    ["21 values", { values: Array.from({ length: 21 }, (_v, i) => `v${i}`) }],
    ["a field that is not a key", { field: "not-a-uuid" }],
  ])("refuses %s", (_name, over) => {
    expect(formVisibleWhen.safeParse({ ...good, ...over }).success).toBe(false);
  });
});

describe("formDetailJson", () => {
  const detail = {
    id: community,
    slug: "contact",
    title: "Sentinel Form",
    description: null,
    status: "draft",
    rowVersion: 1,
    createdAt: "2026-12-20T09:00:00.000Z",
    updatedAt: "2026-12-20T09:00:00.000Z",
    submissionCount: 0,
    draft: null,
    published: null,
    recipientUserIds: [],
  };

  it("FU-23 requires uploads_available as a boolean on the builder's form read", () => {
    expect(formDetailJson.safeParse({ ...detail, uploads_available: false }).success).toBe(true);
    expect(formDetailJson.safeParse({ ...detail, uploads_available: true }).success).toBe(true);
    expect(formDetailJson.safeParse(detail).success).toBe(false);
    expect(formDetailJson.safeParse({ ...detail, uploads_available: "true" }).success).toBe(false);
  });
});

// ---- Public upload: POST /v1/public/forms/uploads (FU-30, FU-41 at the schema) ----------------

const uploadBody = {
  community,
  form: "contact",
  version: 3,
  field: fieldKey,
  content_type: "application/pdf",
  size: 1024,
  turnstile_token: "synthetic-token",
};

describe("publicFormUploadRequest", () => {
  it("accepts a well-formed body", () => {
    expect(publicFormUploadRequest.parse(uploadBody)).toEqual(uploadBody);
  });

  it("accepts each of the eleven content types and no other", () => {
    expect(FORM_UPLOAD_CONTENT_TYPES).toHaveLength(11);
    for (const contentType of FORM_UPLOAD_CONTENT_TYPES) {
      expect(
        publicFormUploadRequest.safeParse({ ...uploadBody, content_type: contentType }).success,
      ).toBe(true);
    }
    for (const contentType of [
      "image/svg+xml",
      "application/zip",
      "application/x-rar-compressed",
      "audio/mpeg",
      "video/mp4",
      "",
    ]) {
      expect(
        publicFormUploadRequest.safeParse({ ...uploadBody, content_type: contentType }).success,
        contentType,
      ).toBe(false);
    }
  });

  it("takes a size from 1 byte to 10 MiB inclusive and refuses 0 and one byte more", () => {
    expect(publicFormUploadRequest.safeParse({ ...uploadBody, size: 1 }).success).toBe(true);
    expect(
      publicFormUploadRequest.safeParse({ ...uploadBody, size: FORM_UPLOAD_MAX_BYTES }).success,
    ).toBe(true);
    expect(FORM_UPLOAD_MAX_BYTES).toBe(10_485_760);
    expect(publicFormUploadRequest.safeParse({ ...uploadBody, size: 0 }).success).toBe(false);
    expect(
      publicFormUploadRequest.safeParse({ ...uploadBody, size: FORM_UPLOAD_MAX_BYTES + 1 }).success,
    ).toBe(false);
  });

  it("refuses a file name and any other unknown key, and a missing field", () => {
    expect(publicFormUploadRequest.safeParse({ ...uploadBody, name: "tax.pdf" }).success).toBe(
      false,
    );
    expect(publicFormUploadRequest.safeParse({ ...uploadBody, extra: 1 }).success).toBe(false);
    const withoutField: Record<string, unknown> = { ...uploadBody };
    delete withoutField["field"];
    expect(publicFormUploadRequest.safeParse(withoutField).success).toBe(false);
  });
});

describe("publicFormUploadResponse", () => {
  it("is the answer, or one of the refusals with its code", () => {
    const answer = {
      upload: token,
      expires_at: "2026-12-14T03:00:00.000Z",
      post: { url: "https://files.example.org/", fields: { key: "k" } },
    };
    expect(publicFormUploadResponse.parse(answer)).toEqual(answer);
    for (const error of [
      "invalid",
      "turnstile_failed",
      "form_changed",
      "rate_limited",
      "unavailable",
    ]) {
      expect(publicFormUploadResponse.safeParse({ error }).success, error).toBe(true);
    }
    expect(publicFormUploadResponse.safeParse({ error: "other" }).success).toBe(false);
    expect(publicFormUploadResponse.safeParse({ ...answer, extra: 1 }).success).toBe(false);
  });
});
