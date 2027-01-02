import { describe, expect, it } from "vitest";

import formsModule from "../module.manifest.js";

// The classification of every column, restated here from the spec's Data section so a change to
// the manifest alone fails this test. Class names: public, internal, confidential,
// confidential-blind, restricted.
const CLASSES: Record<string, Record<string, string>> = {
  forms: {
    org_id: "internal",
    community_id: "internal",
    id: "internal",
    slug: "public",
    title: "public",
    description: "public",
    status: "internal",
    created_by: "internal",
    created_at: "internal",
    updated_at: "internal",
    row_version: "internal",
    system_key: "internal",
    deleted_at: "internal",
    deleted_by: "internal",
  },
  form_versions: {
    org_id: "internal",
    community_id: "internal",
    id: "internal",
    form_id: "internal",
    number: "internal",
    state: "internal",
    definition: "public",
    settings: "internal",
    published_at: "internal",
    created_at: "internal",
  },
  form_submissions: {
    org_id: "internal",
    community_id: "internal",
    id: "internal",
    form_id: "internal",
    version_id: "internal",
    reference: "internal",
    token: "internal",
    is_minor: "internal",
    submitted_at: "internal",
    person_id: "internal",
    answers: "confidential",
    answers_restricted: "restricted",
    child_answers: "restricted",
    submitter_email_bidx: "confidential-blind",
    submitter_phone_bidx: "confidential-blind",
  },
  form_submission_keys: {
    org_id: "internal",
    community_id: "internal",
    id: "internal",
    submission_id: "internal",
    wrapped: "internal",
    key_version: "internal",
    parent_key_id: "internal",
  },
  form_recipients: {
    org_id: "internal",
    community_id: "internal",
    id: "internal",
    form_id: "internal",
    user_id: "internal",
    created_at: "internal",
  },
  public_site_origins: {
    org_id: "internal",
    community_id: "internal",
    id: "internal",
    origin: "internal",
    created_at: "internal",
  },
  public_rate_limits: {
    org_id: "internal",
    community_id: "internal",
    scope: "internal",
    key_hash: "internal",
    window_start: "internal",
    count: "internal",
  },
  form_submission_files: {
    org_id: "internal",
    community_id: "internal",
    id: "internal",
    form_id: "internal",
    version_id: "internal",
    field_key: "internal",
    file_id: "internal",
    submission_id: "internal",
    created_at: "internal",
    expires_at: "internal",
    claimed_at: "internal",
  },
};

describe("forms manifest", () => {
  it("declares the module, its permissions and the module.forms feature", () => {
    expect(formsModule.key).toBe("forms");
    expect(formsModule.version).toBe(1);
    expect(formsModule.requires).toEqual([
      "core.usage",
      "core.people",
      "core.access",
      "core.files",
    ]);
    expect(formsModule.features).toEqual(["module.forms"]);
    expect(formsModule.permissions).toEqual(["forms.manage", "enquiries.view", "enquiries.export"]);
    expect(formsModule.publishes).toEqual([]);
    expect(formsModule.subscribes).toEqual([]);
    expect(formsModule.website).toBeUndefined();
  });

  it("classifies every column of every table as the spec says, and nothing else", () => {
    const expected: Record<string, string> = {};
    for (const [table, columns] of Object.entries(CLASSES)) {
      for (const [column, cls] of Object.entries(columns)) {
        expected[`${table}.${column}`] = cls;
      }
    }
    expect(formsModule.dataClasses).toEqual(expected);
  });

  it("FU-81 lists every new link-table column, eleven in all, each internal", () => {
    const link = Object.entries(formsModule.dataClasses ?? {})
      .filter(([key]) => key.startsWith("form_submission_files."))
      .map(([key, value]) => [key.slice("form_submission_files.".length), value]);
    expect(link).toHaveLength(11);
    expect(link.every(([, value]) => value === "internal")).toBe(true);
  });

  it("FU-80 requires core.files as a manifest declaration only", () => {
    expect(formsModule.requires).toContain("core.files");
    expect(formsModule.ports).toEqual([]);
  });

  it("keeps sealed answers and blind indexes as the only sensitive columns", () => {
    const sensitive = Object.entries(formsModule.dataClasses ?? {})
      .filter(([, value]) => value.startsWith("confidential") || value === "restricted")
      .map(([key]) => key)
      .sort();
    expect(sensitive).toEqual([
      "form_submissions.answers",
      "form_submissions.answers_restricted",
      "form_submissions.child_answers",
      "form_submissions.submitter_email_bidx",
      "form_submissions.submitter_phone_bidx",
    ]);
  });
});
