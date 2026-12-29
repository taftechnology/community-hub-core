import { CommerceError } from "./error.js";
import type { PictureRole } from "./values.js";

/** Pictures besides the main one. */
export const GALLERY_MAX = 12;
export const MAX_PICTURE_ALT = 200;

export interface PictureInput {
  readonly fileId: string;
  readonly alt?: string | null | undefined;
}

export interface PicturesInput {
  readonly main?: PictureInput | null | undefined;
  readonly gallery?: readonly PictureInput[] | undefined;
  readonly noChildrenConfirmed?: boolean | undefined;
}

export interface PictureSlot {
  readonly role: PictureRole;
  readonly position: number;
  readonly fileId: string;
  readonly alt: string | null;
}

export interface Picture extends PictureSlot {
  readonly id: string;
  readonly productId: string;
  readonly publicObjectKey: string | null;
  readonly confirmedAt: Date | null;
  readonly confirmedBy: string | null;
  readonly createdAt: Date;
}

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether the website shows a product of this status, and so its pictures. */
export function isShown(status: string): boolean {
  return status === "active" || status === "sold_out";
}

function slot(input: PictureInput, role: PictureRole, position: number): PictureSlot {
  if (typeof input?.fileId !== "string" || !ID_RE.test(input.fileId)) {
    throw new CommerceError("invalid_input");
  }
  const alt = input.alt?.trim() ?? "";
  if ([...alt].length > MAX_PICTURE_ALT) {
    throw new CommerceError("invalid_input");
  }
  return { role, position, fileId: input.fileId.toLowerCase(), alt: alt === "" ? null : alt };
}

/** The pictures the product is to have: the ones it has, with each key the save names replaced. */
export function arrangePictures(
  current: readonly PictureSlot[],
  input: PicturesInput,
): PictureSlot[] {
  if ((input.gallery?.length ?? 0) > GALLERY_MAX) {
    throw new CommerceError("invalid_input");
  }
  const main =
    input.main === undefined
      ? current.filter((p) => p.role === "main")
      : input.main === null
        ? []
        : [slot(input.main, "main", 0)];
  const gallery =
    input.gallery === undefined
      ? current.filter((p) => p.role === "gallery")
      : input.gallery.map((picture, position) => slot(picture, "gallery", position));
  const seen = new Set<string>();
  for (const picture of [...main, ...gallery]) {
    if (seen.has(picture.fileId)) {
      throw new CommerceError("picture_invalid", picture.role);
    }
    seen.add(picture.fileId);
  }
  return [...main, ...gallery];
}

/**
 * The rows a save leaves. A shown product keeps each confirmation it has and needs the box for any
 * picture without one; a product that isn't shown keeps none.
 */
export function decidePictures(
  current: readonly Picture[],
  decision: {
    readonly shown: boolean;
    readonly input: PicturesInput;
    readonly actorUserId: string;
    readonly at: Date;
    readonly productId: string;
    readonly newId: () => string;
  },
): Picture[] {
  const before = new Map(current.map((picture) => [picture.fileId, picture]));
  return arrangePictures(current, decision.input).map((next) => {
    const old = before.get(next.fileId);
    let confirmedAt: Date | null = null;
    let confirmedBy: string | null = null;
    if (decision.shown) {
      confirmedAt = old?.confirmedAt ?? null;
      confirmedBy = old?.confirmedBy ?? null;
      if (confirmedAt === null) {
        if (decision.input.noChildrenConfirmed !== true) {
          throw new CommerceError("confirm_no_children", "noChildrenConfirmed");
        }
        confirmedAt = decision.at;
        confirmedBy = decision.actorUserId;
      }
    }
    return {
      ...next,
      id: old?.id ?? decision.newId(),
      productId: decision.productId,
      publicObjectKey: old?.publicObjectKey ?? null,
      confirmedAt,
      confirmedBy,
      createdAt: old?.createdAt ?? decision.at,
    };
  });
}
