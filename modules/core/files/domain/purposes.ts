export interface PurposeRule {
  readonly contentTypes: readonly string[];
  readonly maxBytes: number;
  /**
   * The permission a staff user must hold, or several that are all needed. Null for a purpose no
   * staff user may create, complete or open (a visitor's form attachment): every user actor is
   * refused for it.
   */
  readonly permission: string | readonly [string, ...string[]] | null;
  /** The module a community must have switched on to upload for this purpose. */
  readonly module:
    | "module.engagement"
    | "people.households"
    | "module.records"
    | "module.volunteers"
    | "module.commerce";
  /**
   * False for a purpose whose file is never copied to the public bucket. `publishCopy` refuses it
   * before any store call. Absent means a public copy is allowed.
   */
  readonly publicCopy?: false;
  /** The name a browser saves the file under, when the purpose fixes one. Never the uploader's. */
  readonly downloadName?: string;
  /** True for a purpose a signed-out visitor may create and complete (the visitor actor). */
  readonly visitorUpload?: true;
  /** True for a purpose whose files are private: never a public copy, never on the CDN list. */
  readonly restricted?: true;
  /** True for a purpose whose pictures may not say where they were taken. JPEG only. */
  readonly noLocation?: true;
}

export const PURPOSES = {
  bulletin_pdf: {
    contentTypes: ["application/pdf"],
    maxBytes: 52_428_800,
    permission: "bulletins.manage",
    module: "module.engagement",
  },
  community_logo: {
    contentTypes: ["image/png", "image/jpeg", "image/webp"],
    maxBytes: 2_097_152,
    permission: "settings.manage",
    module: "module.engagement",
  },
  mobile_home_picture: {
    contentTypes: ["image/png", "image/jpeg", "image/webp"],
    maxBytes: 2_097_152,
    permission: "settings.manage",
    module: "module.engagement",
  },
  // The browser redraws every picture to JPEG, which leaves its location behind; this refuses one
  // that still has it (spec 2026-12-25-event-images).
  event_picture: {
    contentTypes: ["image/jpeg"],
    maxBytes: 2_097_152,
    permission: "events.manage",
    module: "module.engagement",
    noLocation: true,
  },
  // A photo on an adult's or a family's life event, a religious record: private bucket only, never a
  // public copy, and no location (spec 2026-12-26-life-event-photos).
  life_event_photo: {
    contentTypes: ["image/jpeg"],
    maxBytes: 2_097_152,
    permission: ["people.manage", "people.restricted.read"],
    module: "people.households",
    publicCopy: false,
    restricted: true,
    noLocation: true,
    downloadName: "photo.jpg",
  },
  // A certificate is a religious record (architecture §12.1): private bucket only, never a public
  // copy, opened through a short-lived presigned link (ADR 0042 point 4).
  certificate_pdf: {
    contentTypes: ["application/pdf"],
    maxBytes: 10_485_760,
    permission: "certifications.manage",
    module: "module.engagement",
    publicCopy: false,
    downloadName: "certificate.pdf",
  },
  // A paper on a parish record (a contract, a licence): it can name a person, so private bucket
  // only, never a public copy, opened through a short-lived link (spec 2026-12-27-records).
  record_document: {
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
  },
  // A paper on a volunteer (a certificate, a reference): private bucket only, never a public copy,
  // opened through a short-lived link (spec 2026-12-27-volunteers).
  volunteer_document: {
    contentTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxBytes: 10_485_760,
    permission: "volunteers.manage",
    module: "module.volunteers",
    publicCopy: false,
    restricted: true,
  },
  // A picture of a shop product. Public copies are made when staff save an Active or Sold out
  // product (spec 2026-12-28-commerce).
  product_picture: {
    contentTypes: ["image/jpeg"],
    maxBytes: 2_097_152,
    permission: "commerce.manage",
    module: "module.commerce",
    noLocation: true,
  },
  // A file a visitor attaches to a public form (spec, C. Uploads). No staff permission: only the
  // visitor actor creates it, and only the forms port attaches it. Restricted, so no public copy.
  form_attachment: {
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
  },
} as const satisfies Record<string, PurposeRule>;

export type FilePurpose = keyof typeof PURPOSES;

export function isPurpose(value: unknown): value is FilePurpose {
  return typeof value === "string" && Object.hasOwn(PURPOSES, value);
}

export function purposeRule(purpose: string): PurposeRule | null {
  return isPurpose(purpose) ? PURPOSES[purpose] : null;
}

/** Every permission a staff user needs for a purpose. Null where no staff user may have it. */
export function requiredPermissions(rule: PurposeRule): readonly string[] | null {
  return typeof rule.permission === "string" ? [rule.permission] : rule.permission;
}

/** False for a purpose with no public copy, and for a purpose that does not exist. */
export function allowsPublicCopy(purpose: string): boolean {
  const rule = purposeRule(purpose);
  return rule !== null && rule.publicCopy !== false;
}
