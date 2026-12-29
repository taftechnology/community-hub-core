import { describe, expect, it } from "vitest";

import {
  PURPOSES,
  allowsPublicCopy,
  isPurpose,
  purposeRule,
  requiredPermissions,
  type PurposeRule,
} from "./purposes.js";

describe("purposes", () => {
  it("pins the bulletin PDF rule", () => {
    expect(PURPOSES.bulletin_pdf).toEqual({
      contentTypes: ["application/pdf"],
      maxBytes: 52_428_800,
      permission: "bulletins.manage",
      module: "module.engagement",
    });
  });

  it("pins the community logo rule: three image types, 2 MB, settings.manage", () => {
    expect(PURPOSES.community_logo).toEqual({
      contentTypes: ["image/png", "image/jpeg", "image/webp"],
      maxBytes: 2_097_152,
      permission: "settings.manage",
      module: "module.engagement",
    });
    expect(isPurpose("community_logo")).toBe(true);
  });

  it("pins the mobile home picture rule: the logo's three image types, 2 MB, settings.manage", () => {
    expect(PURPOSES.mobile_home_picture).toEqual({
      contentTypes: ["image/png", "image/jpeg", "image/webp"],
      maxBytes: 2_097_152,
      permission: "settings.manage",
      module: "module.engagement",
    });
    expect(isPurpose("mobile_home_picture")).toBe(true);
  });

  it("pins the certificate PDF rule: PDF only, 10 MB, certifications.manage, no public copy, a fixed name", () => {
    expect(PURPOSES.certificate_pdf).toEqual({
      contentTypes: ["application/pdf"],
      maxBytes: 10_485_760,
      permission: "certifications.manage",
      module: "module.engagement",
      publicCopy: false,
      downloadName: "certificate.pdf",
    });
    expect(isPurpose("certificate_pdf")).toBe(true);
  });

  it("pins the event picture rule: JPEG only, 2 MB, events.manage, no location", () => {
    expect(PURPOSES.event_picture).toEqual({
      contentTypes: ["image/jpeg"],
      maxBytes: 2_097_152,
      permission: "events.manage",
      module: "module.engagement",
      noLocation: true,
    });
  });

  it("pins the life event photo rule: JPEG only, 2 MB, private, no public copy, no location", () => {
    expect(PURPOSES.life_event_photo).toEqual({
      contentTypes: ["image/jpeg"],
      maxBytes: 2_097_152,
      permission: ["people.manage", "people.restricted.read"],
      module: "people.households",
      publicCopy: false,
      restricted: true,
      noLocation: true,
      downloadName: "photo.jpg",
    });
    expect(isPurpose("life_event_photo")).toBe(true);
    expect(allowsPublicCopy("life_event_photo")).toBe(false);
  });

  it("pins the volunteer document rule: PDF, JPEG and PNG, 10 MB, private, no public copy", () => {
    expect(PURPOSES.volunteer_document).toEqual({
      contentTypes: ["application/pdf", "image/jpeg", "image/png"],
      maxBytes: 10_485_760,
      permission: "volunteers.manage",
      module: "module.volunteers",
      publicCopy: false,
      restricted: true,
    });
    expect(isPurpose("volunteer_document")).toBe(true);
    expect(allowsPublicCopy("volunteer_document")).toBe(false);
  });

  it("pins the record document rule: eight types, 10 MB, records.manage, private, no public copy", () => {
    expect(PURPOSES.record_document).toEqual({
      contentTypes: [
        "application/pdf",
        "application/msword",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.ms-excel",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "text/plain",
        "image/jpeg",
        "image/png",
      ],
      maxBytes: 10_485_760,
      permission: "records.manage",
      module: "module.records",
      publicCopy: false,
      restricted: true,
    });
    expect(isPurpose("record_document")).toBe(true);
    expect(allowsPublicCopy("record_document")).toBe(false);
  });

  it("pins the product picture rule: JPEG, 2 MB, commerce.manage, no location", () => {
    expect(PURPOSES.product_picture).toEqual({
      contentTypes: ["image/jpeg"],
      maxBytes: 2_097_152,
      permission: "commerce.manage",
      module: "module.commerce",
      noLocation: true,
    });
    expect(isPurpose("product_picture")).toBe(true);
    expect(allowsPublicCopy("product_picture")).toBe(true);
  });

  it("allows a public copy for every purpose except a certificate", () => {
    expect(allowsPublicCopy("bulletin_pdf")).toBe(true);
    expect(allowsPublicCopy("community_logo")).toBe(true);
    expect(allowsPublicCopy("mobile_home_picture")).toBe(true);
    expect(allowsPublicCopy("event_picture")).toBe(true);
    expect(allowsPublicCopy("certificate_pdf")).toBe(false);
    expect(allowsPublicCopy("avatar")).toBe(false);
  });

  it("names the permissions a staff user needs, every one of them", () => {
    expect(requiredPermissions(PURPOSES.life_event_photo)).toEqual([
      "people.manage",
      "people.restricted.read",
    ]);
    expect(requiredPermissions(PURPOSES.bulletin_pdf)).toEqual(["bulletins.manage"]);
    expect(requiredPermissions(PURPOSES.form_attachment)).toBeNull();
  });

  it("belongs to Engagement, except the life event photo, the record and volunteer documents and the product picture", () => {
    const other: Record<string, string> = {
      life_event_photo: "people.households",
      record_document: "module.records",
      volunteer_document: "module.volunteers",
      product_picture: "module.commerce",
    };
    for (const [purpose, rule] of Object.entries(PURPOSES)) {
      expect(rule.module, purpose).toBe(other[purpose] ?? "module.engagement");
    }
  });

  it("refuses an unknown purpose, including inherited names", () => {
    for (const bad of ["avatar", "", "constructor", "__proto__", "toString"]) {
      expect(isPurpose(bad), bad).toBe(false);
      expect(purposeRule(bad), bad).toBeNull();
    }
    expect(isPurpose("bulletin_pdf")).toBe(true);
  });
});

describe("form attachment purpose (Task 7)", () => {
  it("FU-55 pins the form attachment rule: visitor upload only, no permission, restricted, no public copy, 10 MB, eleven types", () => {
    expect(PURPOSES.form_attachment).toEqual({
      contentTypes: [
        "application/pdf",
        "image/jpeg",
        "image/png",
        "image/gif",
        "image/webp",
        "application/msword",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.ms-excel",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "text/plain",
        "text/csv",
      ],
      maxBytes: 10_485_760,
      permission: null,
      module: "module.engagement",
      publicCopy: false,
      visitorUpload: true,
      restricted: true,
    });
    expect(isPurpose("form_attachment")).toBe(true);
    expect(allowsPublicCopy("form_attachment")).toBe(false);
  });

  it("FU-55 only the form attachment purpose has a null permission", () => {
    for (const [purpose, rule] of Object.entries(PURPOSES)) {
      if (purpose === "form_attachment") {
        continue;
      }
      expect(rule.permission, purpose).not.toBeNull();
      expect((rule as PurposeRule).visitorUpload, purpose).toBeUndefined();
    }
  });
});
