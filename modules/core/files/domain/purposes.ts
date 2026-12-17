export interface PurposeRule {
  readonly contentTypes: readonly string[];
  readonly maxBytes: number;
  readonly permission: string;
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
} as const satisfies Record<string, PurposeRule>;

export type FilePurpose = keyof typeof PURPOSES;

export function isPurpose(value: unknown): value is FilePurpose {
  return typeof value === "string" && Object.hasOwn(PURPOSES, value);
}

export function purposeRule(purpose: string): PurposeRule | null {
  return isPurpose(purpose) ? PURPOSES[purpose] : null;
}
