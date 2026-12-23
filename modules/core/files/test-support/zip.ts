/**
 * Builds a zip archive in code, for the content-check tests. Synthetic and stored (no compression),
 * with CRC 0: the content check reads entry names and the directory, never the data.
 */

export interface ZipEntry {
  readonly name: string;
  readonly data?: Uint8Array;
  /** Zero bytes added to this entry's central-directory comment, to make the directory large. */
  readonly commentBytes?: number;
}

export interface ZipOptions {
  /** The end-of-central-directory comment. */
  readonly comment?: Uint8Array;
  /** Overrides the entry count in the end record (the refusal cases). */
  readonly entryCount?: number;
  /** Overrides the central directory's offset in the end record (the refusal cases). */
  readonly directoryOffset?: number;
  /** Bytes appended after the end record. */
  readonly trailing?: Uint8Array;
}

const encoder = new TextEncoder();

function record(size: number, fill: (view: DataView) => void): Uint8Array {
  const bytes = new Uint8Array(size);
  fill(new DataView(bytes.buffer));
  return bytes;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function buildZip(entries: readonly ZipEntry[], options: ZipOptions = {}): Uint8Array {
  const locals: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const data = entry.data ?? new Uint8Array(0);
    const comment = new Uint8Array(entry.commentBytes ?? 0);
    const local = concat([
      record(30, (view) => {
        view.setUint32(0, 0x04034b50, true);
        view.setUint16(4, 20, true);
        view.setUint32(18, data.length, true);
        view.setUint32(22, data.length, true);
        view.setUint16(26, name.length, true);
      }),
      name,
      data,
    ]);
    directory.push(
      concat([
        record(46, (view) => {
          view.setUint32(0, 0x02014b50, true);
          view.setUint16(4, 20, true);
          view.setUint16(6, 20, true);
          view.setUint32(20, data.length, true);
          view.setUint32(24, data.length, true);
          view.setUint16(28, name.length, true);
          view.setUint16(32, comment.length, true);
          view.setUint32(42, offset, true);
        }),
        name,
        comment,
      ]),
    );
    locals.push(local);
    offset += local.length;
  }

  const directoryBytes = concat(directory);
  const directoryOffset = options.directoryOffset ?? offset;
  const count = options.entryCount ?? entries.length;
  const endComment = options.comment ?? new Uint8Array(0);
  const end = concat([
    record(22, (view) => {
      view.setUint32(0, 0x06054b50, true);
      view.setUint16(8, count & 0xffff, true);
      view.setUint16(10, count & 0xffff, true);
      view.setUint32(12, directoryBytes.length, true);
      view.setUint32(16, directoryOffset, true);
      view.setUint16(20, endComment.length, true);
    }),
    endComment,
  ]);
  return concat([...locals, directoryBytes, end, options.trailing ?? new Uint8Array(0)]);
}

/** A minimal genuine Office package: the two parts every docx or xlsx has, `[Content_Types].xml` last. */
export function officeZip(kind: "docx" | "xlsx", extra: readonly ZipEntry[] = []): Uint8Array {
  const body = kind === "docx" ? "word/document.xml" : "xl/workbook.xml";
  return buildZip([
    { name: body, data: encoder.encode("<synthetic/>") },
    ...extra,
    { name: "[Content_Types].xml", data: encoder.encode("<Types/>") },
  ]);
}
