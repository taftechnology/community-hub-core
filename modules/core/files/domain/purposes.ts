export interface PurposeRule {
  readonly contentTypes: readonly string[];
  readonly maxBytes: number;
  readonly permission: string;
  /**
   * False for a purpose whose file is never copied to the public bucket. `publishCopy` refuses it
   * before any store call. Absent means a public copy is allowed.
   */
  readonly publicCopy?: false;
  /** The name a browser saves the file under, when the purpose fixes one. Never the uploader's. */
  readonly downloadName?: string;
}

export const PURPOSES = {
  bulletin_pdf: {
    contentTypes: ["application/pdf"],
    maxBytes: 52_428_800,
    permission: "bulletins.manage",
  },
  community_logo: {
    contentTypes: ["image/png", "image/jpeg", "image/webp"],
    maxBytes: 2_097_152,
    permission: "settings.manage",
  },
  mobile_home_picture: {
    contentTypes: ["image/png", "image/jpeg", "image/webp"],
    maxBytes: 2_097_152,
    permission: "settings.manage",
  },
  // A certificate is a religious record (architecture §12.1): private bucket only, never a public
  // copy, opened through a short-lived presigned link (ADR 0042 point 4).
  certificate_pdf: {
    contentTypes: ["application/pdf"],
    maxBytes: 10_485_760,
    permission: "certifications.manage",
    publicCopy: false,
    downloadName: "certificate.pdf",
  },
} as const satisfies Record<string, PurposeRule>;

export type FilePurpose = keyof typeof PURPOSES;

export function isPurpose(value: unknown): value is FilePurpose {
  return typeof value === "string" && Object.hasOwn(PURPOSES, value);
}

export function purposeRule(purpose: string): PurposeRule | null {
  return isPurpose(purpose) ? PURPOSES[purpose] : null;
}

/** False for a purpose with no public copy, and for a purpose that does not exist. */
export function allowsPublicCopy(purpose: string): boolean {
  const rule = purposeRule(purpose);
  return rule !== null && rule.publicCopy !== false;
}
