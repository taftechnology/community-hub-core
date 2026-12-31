// Apart from the schemas, so that the ops console can use them without carrying the schemas.

export const TEMPLATE_NAME_MAX = 80;
/** Jellycube's own limit for a template. */
export const TEMPLATE_FILE_MAX_BYTES = 64 * 1024 * 1024;
export const TEMPLATE_PIECE_BYTES = 1024 * 1024;
/** The console shrinks a picture to a JPEG below this before it sends it. */
export const TEMPLATE_COVER_MAX_BYTES = 512 * 1024;

export const templatePieceCount = (sizeBytes: number) =>
  Math.ceil(sizeBytes / TEMPLATE_PIECE_BYTES);
