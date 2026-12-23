// A file answer as the Enquiries screens show it. Pure: no request, no state.

/**
 * The content types a browser shows inline. This is the files service's own list
 * (modules/core/files/domain/keys.ts, INLINE_CONTENT_TYPES); a test reads that file and fails if the
 * two differ, because the admin does not bundle server code.
 */
export const INLINE_TYPES: readonly string[] = [
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
];

/** The content types a file field takes, as people read them. Any other type is shown as it is. */
const FILE_TYPE_NAMES: Readonly<Partial<Record<string, string>>> = {
  "application/pdf": "PDF",
  "image/jpeg": "JPEG image",
  "image/png": "PNG image",
  "image/gif": "GIF image",
  "image/webp": "WebP image",
  "application/msword": "Word document",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "Word document",
  "application/vnd.ms-excel": "Excel spreadsheet",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "Excel spreadsheet",
  "text/plain": "Text file",
  "text/csv": "CSV file",
};

export interface FileDetails {
  readonly name: string;
  readonly type: string;
  readonly size: number;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${String(bytes)} bytes`;
  }
  if (bytes < 1024 * 1024) {
    return `${String(Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** "<name> (<type>, <size>)", the way the detail shows a file. */
export function fileLine(file: FileDetails): string {
  return `${file.name} (${FILE_TYPE_NAMES[file.type] ?? file.type}, ${formatSize(file.size)})`;
}

/**
 * Said when the browser refuses the new tab a file opens in. The tab is opened in the click itself
 * (a pop-up blocker allows that), so a refusal here means the person has to allow pop-ups.
 */
export const TAB_BLOCKED =
  "Your browser blocked the new tab. Allow pop-ups for this site and try again.";

/** The label of an adult's button: Open for a type shown inline, Download for every other type. */
export function openLabelFor(type: string): "Open" | "Download" {
  return INLINE_TYPES.includes(type) ? "Open" : "Download";
}
