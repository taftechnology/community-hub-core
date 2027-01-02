import { describe, expect, it } from "vitest";

import { isAuditAction, isAuditPurpose } from "@community-hub/kernel/module";

import "../public/index.js";

const ACTIONS = [
  "forms.form.created",
  "forms.form.updated",
  "forms.form.published",
  "forms.form.status_changed",
  "forms.form.duplicated",
  "forms.form.deleted",
  "forms.form.restored",
  "forms.form.deleted_now",
  "forms.form.origins_changed",
  "forms.permission.denied",
  "forms.submission.read",
  "forms.submission.read_restricted",
  "forms.submission.deleted",
  "forms.submissions.exported",
  "forms.child_field.viewed",
  "forms.attachment.opened",
  "forms.child_attachment.opened",
];

describe("forms audit registrations", () => {
  it("registers every action and its purpose, and the View's own purpose", () => {
    for (const name of ACTIONS) {
      expect(isAuditAction(name), name).toBe(true);
      expect(isAuditPurpose(name), name).toBe(true);
    }
    expect(isAuditPurpose("forms.child_view.field")).toBe(true);
  });
});
