import { describe, expect, it } from "vitest";

import { buildZip, officeZip } from "../test-support/zip.js";
import { checkContent, readPlan, SIGNATURE_WINDOW_BYTES } from "./signature.js";

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const DOC = "application/msword";
const XLS = "application/vnd.ms-excel";
const TEXT_TYPES = ["text/plain", "text/csv"];

/** The read the files service makes for a file of this size, then the check. */
function check(contentType: string, bytes: Uint8Array): boolean {
  const plan = readPlan(contentType);
  const head = bytes.slice(0, plan?.head ?? SIGNATURE_WINDOW_BYTES);
  const tail =
    plan === null || plan.tail === 0
      ? new Uint8Array(0)
      : bytes.slice(Math.max(0, bytes.length - plan.tail));
  return checkContent(contentType, { size: bytes.length, head, tail });
}

function padded(head: readonly number[] | Uint8Array, length = 2048): Uint8Array {
  const out = new Uint8Array(length).fill(0x20);
  out.set(head, 0);
  return out;
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
const OLE2 = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

/** One genuine sample for each of the eleven types, and a sample of another type for each. */
const SAMPLES: readonly { type: string; sample: Uint8Array; mismatch: Uint8Array }[] = [
  {
    type: "application/pdf",
    sample: padded(enc("%PDF-1.7")),
    mismatch: padded([0x4d, 0x5a, 0x90, 0x00]), // an executable (MZ) renamed to PDF
  },
  { type: "image/png", sample: padded(PNG), mismatch: padded(JPEG) },
  { type: "image/jpeg", sample: padded(JPEG), mismatch: padded(PNG) },
  {
    type: "image/webp",
    sample: padded([...enc("RIFF"), 1, 2, 3, 4, ...enc("WEBPVP8 ")]),
    mismatch: padded(enc("GIF89a")),
  },
  { type: "image/gif", sample: padded(enc("GIF89a")), mismatch: padded(enc("GIF88a")) },
  { type: DOC, sample: padded(OLE2), mismatch: padded(enc("%PDF-1.7")) },
  { type: XLS, sample: padded(OLE2), mismatch: padded(enc("%PDF-1.7")) },
  { type: DOCX, sample: officeZip("docx"), mismatch: officeZip("xlsx") },
  { type: XLSX, sample: officeZip("xlsx"), mismatch: officeZip("docx") },
  {
    type: "text/plain",
    sample: enc("Synthetic note.\nSecond line\twith a tab\r\n"),
    mismatch: new Uint8Array([0x41, 0x00, 0x42]),
  },
  {
    type: "text/csv",
    sample: enc("name,amount\r\nSentinel Alpha,12\r\n"),
    mismatch: padded(PNG),
  },
];

/** Deterministic generator (mulberry32). The fuzz test never uses Math.random. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A view whose index reads past its length throw, so any out-of-buffer read fails the test. */
function guarded(bytes: Uint8Array): Uint8Array {
  return new Proxy(bytes, {
    get(target, prop) {
      if (typeof prop === "string" && /^\d+$/.test(prop) && Number(prop) >= target.length) {
        throw new RangeError("read past the end of the buffer");
      }
      return Reflect.get(target, prop, target) as unknown;
    },
  });
}

describe("readPlan", () => {
  it("reads 1,024 bytes for a PDF or an image, 64 KiB for text, and 1,024 plus a 64 KiB tail for Office files", () => {
    expect(readPlan("application/pdf")).toEqual({ kind: "prefix", head: 1024, tail: 0 });
    expect(readPlan("image/gif")).toEqual({ kind: "prefix", head: 1024, tail: 0 });
    expect(readPlan("text/csv")).toEqual({ kind: "text", head: 65536, tail: 0 });
    expect(readPlan(DOCX)).toEqual({ kind: "zip", head: 1024, tail: 65536 });
    expect(readPlan(XLSX)).toEqual({ kind: "zip", head: 1024, tail: 65536 });
  });

  it("has no plan for a type outside the eleven, or a macro-enabled one", () => {
    for (const type of [
      "image/svg+xml",
      "application/zip",
      "application/x-rar-compressed",
      "audio/mpeg",
      "video/mp4",
      "application/vnd.ms-word.document.macroEnabled.12",
      "application/vnd.ms-excel.sheet.macroEnabled.12",
    ]) {
      expect(readPlan(type), type).toBeNull();
    }
  });
});

describe("FU-41 content by signature, for each of the eleven types", () => {
  it("FU-41 each of the eleven types accepts its own sample", () => {
    for (const { type, sample } of SAMPLES) {
      expect(check(type, sample), type).toBe(true);
    }
  });

  it("FU-41 each of the eleven types refuses another type's sample, an empty file and a renamed executable", () => {
    for (const { type, mismatch } of SAMPLES) {
      expect(check(type, mismatch), type).toBe(false);
      expect(check(type, new Uint8Array(0)), type).toBe(false);
    }
    // Zip as docx: a zip that is not a Word package.
    expect(check(DOCX, buildZip([{ name: "a.txt", data: enc("x") }]))).toBe(false);
  });

  it("FU-41 svg, zip, rar, mp3, mp4 and macro-enabled declared types are refused, even with bytes of their own", () => {
    const refused: [string, Uint8Array][] = [
      ["image/svg+xml", enc("<svg xmlns='http://www.w3.org/2000/svg'></svg>")],
      ["application/zip", buildZip([{ name: "a.txt", data: enc("x") }])],
      ["application/x-rar-compressed", enc("Rar!\x1a\x07\x00")],
      ["audio/mpeg", enc("ID3\x03\x00\x00\x00\x00\x00\x00")],
      ["video/mp4", padded([0, 0, 0, 0x18, ...enc("ftypmp42")])],
      ["application/vnd.ms-word.document.macroEnabled.12", officeZip("docx")],
      ["application/vnd.ms-excel.sheet.macroEnabled.12", officeZip("xlsx")],
      ["application/octet-stream", padded(enc("%PDF-1.7"))],
    ];
    for (const [type, bytes] of refused) {
      expect(check(type, bytes), type).toBe(false);
    }
  });

  it("FU-41 a docx and an xlsx without the PK\\x03\\x04 local header are refused", () => {
    // Only the first four bytes change: the central directory after them is still a valid one.
    for (const [type, kind] of [
      [DOCX, "docx"],
      [XLSX, "xlsx"],
    ] as const) {
      const genuine = officeZip(kind);
      expect(check(type, genuine), type).toBe(true);
      const headless = genuine.slice();
      headless.set([0x00, 0x00, 0x00, 0x00], 0);
      expect(check(type, headless), type).toBe(false);
    }
  });

  it("FU-41 a PDF marker lying within the first 1,024 bytes is accepted, and one past them is refused", () => {
    const at = (offset: number): Uint8Array => {
      const out = new Uint8Array(4096).fill(0x20);
      out.set(enc("%PDF-"), offset);
      return out;
    };
    expect(check("application/pdf", at(0))).toBe(true);
    expect(check("application/pdf", at(900))).toBe(true);
    // The marker's five bytes end at byte 1,023: the last position that lies within the window.
    expect(check("application/pdf", at(1019))).toBe(true);
    // Starts at 1,020: its last byte is outside the window, so it is not in the first 1,024 bytes.
    expect(check("application/pdf", at(1020))).toBe(false);
    expect(check("application/pdf", at(1030))).toBe(false);
  });

  it("FU-41 an image signature must be at byte 0, and an SVG or a short image is refused", () => {
    const late = new Uint8Array(64);
    late.set(PNG, 10);
    expect(check("image/png", late)).toBe(false);
    expect(check("image/png", new Uint8Array(PNG.slice(0, 5)))).toBe(false);
    expect(check("image/jpeg", enc("<svg xmlns='http://www.w3.org/2000/svg'></svg>"))).toBe(false);
  });
});

describe("FU-42 Office packages: the central directory and macro indicators", () => {
  const ENTRIES = (extra: { name: string; data?: Uint8Array }[]) => [
    { name: "word/document.xml", data: enc("<synthetic/>") },
    ...extra,
    { name: "[Content_Types].xml", data: enc("<Types/>") },
  ];
  const macroCases: [string, string, Uint8Array][] = [
    ["a vbaProject.bin in word/", DOCX, buildZip(ENTRIES([{ name: "word/vbaProject.bin" }]))],
    [
      "VBAPROJECT.BIN in case variant at the root",
      DOCX,
      buildZip(ENTRIES([{ name: "VBAPROJECT.BIN" }])),
    ],
    ["vbaData.xml in a folder", DOCX, buildZip(ENTRIES([{ name: "word/vba/VBAData.xml" }]))],
    [
      "vbaProjectSignature.bin",
      DOCX,
      buildZip(ENTRIES([{ name: "word/vbaProjectSignature.bin" }])),
    ],
    [
      "a macro part under a backslash path",
      DOCX,
      buildZip(ENTRIES([{ name: "word\\vbaProject.bin" }])),
    ],
    [
      "a macro sheet in xl/macrosheets/",
      XLSX,
      buildZip([
        { name: "xl/workbook.xml" },
        { name: "xl/macrosheets/sheet1.xml" },
        { name: "[Content_Types].xml" },
      ]),
    ],
    ["an ActiveX part", DOCX, buildZip(ENTRIES([{ name: "word/activeX/activeX1.xml" }]))],
    [
      "an embedded OLE object",
      XLSX,
      buildZip([
        { name: "xl/workbook.xml" },
        { name: "xl/embeddings/oleObject1.bin" },
        { name: "[Content_Types].xml" },
      ]),
    ],
    ["a duplicate name in case variants", DOCX, buildZip(ENTRIES([{ name: "WORD/Document.xml" }]))],
    ["no [Content_Types].xml", DOCX, buildZip([{ name: "word/document.xml" }])],
    ["no word/ entry, declared docx", DOCX, officeZip("xlsx")],
    ["no xl/ entry, declared xlsx", XLSX, officeZip("docx")],
    [
      "a crafted end-of-central-directory comment that holds a second end record",
      DOCX,
      (() => {
        // The comment is a fake end record reaching exactly the end of the object: the last one wins,
        // and it describes an empty directory, so the required entries are missing.
        const fake = new Uint8Array(22);
        new DataView(fake.buffer).setUint32(0, 0x06054b50, true);
        return buildZip(ENTRIES([]), { comment: fake });
      })(),
    ],
    ["trailing bytes after the end record", DOCX, buildZip(ENTRIES([]), { trailing: enc("x") })],
    ["an entry count that does not match", DOCX, buildZip(ENTRIES([]), { entryCount: 9 })],
    [
      "a directory outside the object",
      DOCX,
      buildZip(ENTRIES([]), { directoryOffset: 10_000_000 }),
    ],
    [
      "a directory over 64 KiB",
      DOCX,
      buildZip([
        { name: "word/document.xml", commentBytes: 40_000 },
        { name: "word/styles.xml", commentBytes: 40_000 },
        { name: "[Content_Types].xml" },
      ]),
    ],
    [
      "bytes before the first local header",
      DOCX,
      new Uint8Array([...enc("junk"), ...officeZip("docx")]),
    ],
    [
      "a macro-enabled declared type with a genuine docx",
      "application/vnd.ms-word.document.macroEnabled.12",
      officeZip("docx"),
    ],
  ];

  it.each(macroCases)("FU-42 refuses %s", (_label, type, bytes) => {
    expect(check(type, bytes)).toBe(false);
  });

  it("FU-42 a macro part in any path part is refused, not only the last one", () => {
    const cases: [string, Uint8Array][] = [
      [DOCX, buildZip(ENTRIES([{ name: "word/vbaProject.bin/x" }]))],
      [
        XLSX,
        buildZip([
          { name: "xl/workbook.xml" },
          { name: "xl/vbaProject.bin/x" },
          { name: "[Content_Types].xml" },
        ]),
      ],
      [DOCX, buildZip(ENTRIES([{ name: "word/vbaproject.BIN/x" }]))],
    ];
    for (const [type, bytes] of cases) {
      expect(check(type, bytes), type).toBe(false);
    }
  });

  it("FU-42 a macro part with a trailing slash, trailing space, NUL, percent-encoded dot or other case is refused in a docx and an xlsx", () => {
    const names = [
      "vbaProject.bin/",
      "vbaProject.bin ",
      "vbaProject.bin\0",
      "vbaProject%2Ebin",
      "vbaproject.BIN/x",
    ];
    for (const name of names) {
      const docx = buildZip(ENTRIES([{ name: `word/${name}` }]));
      const xlsx = buildZip([
        { name: "xl/workbook.xml" },
        { name: `xl/${name}` },
        { name: "[Content_Types].xml" },
      ]);
      expect(check(DOCX, docx), `docx ${JSON.stringify(name)}`).toBe(false);
      expect(check(XLSX, xlsx), `xlsx ${JSON.stringify(name)}`).toBe(false);
    }
  });

  it("FU-42 a genuine docx and xlsx pass, in either order and with ordinary extra parts", () => {
    expect(check(DOCX, officeZip("docx"))).toBe(true);
    expect(check(XLSX, officeZip("xlsx"))).toBe(true);
    expect(
      check(
        DOCX,
        buildZip([
          { name: "[Content_Types].xml" },
          { name: "word/document.xml" },
          { name: "docProps/core.xml" },
          { name: "word/styles.xml" },
        ]),
      ),
    ).toBe(true);
  });

  it("FU-42 a file with a Word package's bytes under the wrong declared type is refused", () => {
    expect(check(XLSX, officeZip("docx"))).toBe(false);
    expect(check(DOC, officeZip("docx"))).toBe(false);
  });

  it("FU-42 an entry name with a NUL or control character anywhere is refused", () => {
    const names = ["word/vbaProject.bin\0x", "word/a\tb.xml", "word/a\x1Fb.xml", "word/a\x7Fb.xml"];
    for (const name of names) {
      const docx = buildZip(ENTRIES([{ name }]));
      const xlsx = buildZip([
        { name: "xl/workbook.xml" },
        { name: name.replace("word/", "xl/") },
        { name: "[Content_Types].xml" },
      ]);
      expect(check(DOCX, docx), `docx ${JSON.stringify(name)}`).toBe(false);
      expect(check(XLSX, xlsx), `xlsx ${JSON.stringify(name)}`).toBe(false);
    }
    expect(check(DOCX, officeZip("docx"))).toBe(true);
    expect(check(XLSX, officeZip("xlsx"))).toBe(true);
  });
});

describe("FU-A27-L6 the end record: disk numbers and the on-disk entry count", () => {
  // officeZip has no end-of-directory comment, so its end record is the last 22 bytes.
  const END_RECORD_BYTES = 22;
  it.each([
    ["a non-zero disk number", (view: DataView, end: number) => view.setUint16(end + 4, 1, true)],
    [
      "a non-zero disk that holds the directory",
      (view: DataView, end: number) => view.setUint16(end + 6, 1, true),
    ],
    [
      "an on-disk entry count that differs from the total",
      (view: DataView, end: number) => view.setUint16(end + 8, 1, true),
    ],
  ])("FU-A27-L6 refuses a docx whose end record has %s", (_label, edit) => {
    const genuine = officeZip("docx");
    expect(check(DOCX, genuine)).toBe(true);
    const altered = genuine.slice();
    edit(new DataView(altered.buffer), altered.length - END_RECORD_BYTES);
    expect(check(DOCX, altered)).toBe(false);
  });
});

describe("FU-A29-L1 the central directory ends where the end record starts", () => {
  const END_RECORD_BYTES = 22;
  const DOCX_FIRST_NAME = "word/document.xml".length;

  /**
   * A genuine docx with a second central directory of the same size between its directory and its
   * end record. The end record still points at the genuine directory, so a reader that tolerates
   * the extra bytes lists the forged macro part, and the check reads only the genuine one.
   */
  function forgedDirectoryBeforeEndRecord(): Uint8Array {
    const genuine = officeZip("docx");
    const endAt = genuine.length - END_RECORD_BYTES;
    const view = new DataView(genuine.buffer, genuine.byteOffset, genuine.byteLength);
    const size = view.getUint32(endAt + 12, true);
    const start = view.getUint32(endAt + 16, true);
    const forged = genuine.slice(start, start + size);
    // The second record's name, "[Content_Types].xml", is replaced by a macro part of equal length.
    forged.set(enc("word/vbaProject.bin"), DOCX_FIRST_NAME + 46 + 46);
    return new Uint8Array([...genuine.slice(0, endAt), ...forged, ...genuine.slice(endAt)]);
  }

  it("FU-A29-L1 a docx whose central directory does not end at its end record is refused, though its genuine directory reads as valid", () => {
    expect(check(DOCX, forgedDirectoryBeforeEndRecord())).toBe(false);
  });

  it("FU-A29-L1 a docx whose central directory ends exactly at its end record still passes", () => {
    expect(check(DOCX, officeZip("docx"))).toBe(true);
    expect(check(XLSX, officeZip("xlsx"))).toBe(true);
  });
});

describe("FU-A30-N1 a zip64 locator just before the end record is refused", () => {
  const END_RECORD_BYTES = 22;
  const CENTRAL_HEADER_BYTES = 46;
  const ZIP64_RECORD_BYTES = 56;
  const ZIP64_LOCATOR_BYTES = 20;
  const MACRO_NAME = "word/vbaProject.bin";

  /**
   * A genuine docx whose last central-directory entry has a comment holding a forged central header
   * (a macro part), a zip64 end record and a zip64 locator, the locator right before the end record.
   * The genuine directory still ends at the end record, so the check reads only its genuine entries,
   * while a zip reader that follows the locator lists the macro part.
   */
  function zip64InLastComment(): Uint8Array {
    const genuine = officeZip("docx");
    const endAt = genuine.length - END_RECORD_BYTES;
    const view = new DataView(genuine.buffer, genuine.byteOffset, genuine.byteLength);
    const directorySize = view.getUint32(endAt + 12, true);
    const start = view.getUint32(endAt + 16, true);
    let last = start;
    let at = start;
    while (at < endAt) {
      last = at;
      at +=
        CENTRAL_HEADER_BYTES +
        view.getUint16(at + 28, true) +
        view.getUint16(at + 30, true) +
        view.getUint16(at + 32, true);
    }

    const forged = new Uint8Array(CENTRAL_HEADER_BYTES + MACRO_NAME.length);
    new DataView(forged.buffer).setUint32(0, 0x02014b50, true);
    new DataView(forged.buffer).setUint16(28, MACRO_NAME.length, true);
    forged.set(enc(MACRO_NAME), CENTRAL_HEADER_BYTES);

    const zip64 = new Uint8Array(ZIP64_RECORD_BYTES);
    const zip64View = new DataView(zip64.buffer);
    zip64View.setUint32(0, 0x06064b50, true);
    zip64View.setUint32(4, ZIP64_RECORD_BYTES - 12, true);
    zip64View.setUint16(12, 45, true);
    zip64View.setUint16(14, 45, true);
    zip64View.setUint32(24, 1, true);
    zip64View.setUint32(32, 1, true);
    zip64View.setUint32(40, forged.length, true);
    zip64View.setUint32(48, start, true);

    const locator = new Uint8Array(ZIP64_LOCATOR_BYTES);
    const locatorView = new DataView(locator.buffer);
    locatorView.setUint32(0, 0x07064b50, true);
    locatorView.setUint32(8, endAt + forged.length, true);
    locatorView.setUint32(16, 1, true);

    const comment = new Uint8Array([...forged, ...zip64, ...locator]);
    const out = new Uint8Array([...genuine.slice(0, endAt), ...comment, ...genuine.slice(endAt)]);
    const edited = new DataView(out.buffer);
    edited.setUint16(last + 32, comment.length, true);
    edited.setUint32(endAt + comment.length + 12, directorySize + comment.length, true);
    return out;
  }

  it("FU-A30-N1 a docx whose last entry's comment carries a forged directory, a zip64 end record and a zip64 locator is refused", () => {
    expect(check(DOCX, zip64InLastComment())).toBe(false);
  });

  it("FU-A30-N1 the genuine docx and xlsx still pass beside the zip64 shape", () => {
    expect(check(DOCX, officeZip("docx"))).toBe(true);
    expect(check(XLSX, officeZip("xlsx"))).toBe(true);
  });
});

describe("FU-43 text and CSV: the first 64 KiB, no control bytes, valid UTF-8", () => {
  /** 70,000 bytes of "a" with one byte changed; the window is the first 65,536. */
  function longText(at: number, value: number): Uint8Array {
    const out = new Uint8Array(70_000).fill(0x61);
    out[at] = value;
    return out;
  }

  it("FU-43 a NUL at byte 65,535 (the window's last byte) is refused, and one at 65,536 is not checked", () => {
    for (const type of TEXT_TYPES) {
      expect(check(type, longText(65_535, 0)), type).toBe(false);
      expect(check(type, longText(65_536, 0)), type).toBe(true);
    }
  });

  it("FU-43 a multi-byte character cut by the window's end is allowed when the file goes on, and not at the end of a whole file", () => {
    const cut = new Uint8Array(70_000).fill(0x61);
    cut.set([0xc3, 0xa9], 65_535); // "é" with its first byte in the window's last place
    expect(check("text/plain", cut)).toBe(true);

    const whole = new Uint8Array(65_536).fill(0x61);
    whole[65_535] = 0xc3;
    expect(check("text/plain", whole)).toBe(false);
  });

  it("FU-43 a docx and an xlsx over 64 KiB pass, and a macro docx over 64 KiB is refused", () => {
    // 200 KB of entry data pushes the central directory past the first 64 KiB of the object.
    const big = new Uint8Array(200_000);
    expect(check(DOCX, officeZip("docx", [{ name: "word/media/image.bin", data: big }]))).toBe(
      true,
    );
    expect(check(XLSX, officeZip("xlsx", [{ name: "xl/media/blob.bin", data: big }]))).toBe(true);
    expect(check(DOCX, officeZip("docx", [{ name: "word/vbaProject.bin", data: big }]))).toBe(
      false,
    );
  });

  it("FU-43 an end record whose comment does not reach the end of the file is skipped", () => {
    // The comment holds a fake end record (its comment length is 0) followed by five more bytes,
    // so the fake does not reach the end. The genuine record reaches it and its directory is clean.
    const fake = new Uint8Array(22);
    new DataView(fake.buffer).setUint32(0, 0x06054b50, true);
    const comment = new Uint8Array([...fake, ...enc("synth")]);
    expect(
      check(
        DOCX,
        buildZip([{ name: "word/document.xml" }, { name: "[Content_Types].xml" }], { comment }),
      ),
    ).toBe(true);
  });

  it("FU-43 control bytes other than tab, line feed and carriage return are refused", () => {
    for (const value of [0x00, 0x01, 0x08, 0x0b, 0x0c, 0x1b, 0x7f]) {
      expect(
        check("text/csv", enc(`a${String.fromCharCode(value)}b`)),
        `0x${value.toString(16)}`,
      ).toBe(false);
    }
    expect(check("text/csv", enc("a\tb\nc\rd"))).toBe(true);
  });

  it("FU-43 invalid UTF-8, including an encoded surrogate, is refused", () => {
    expect(check("text/plain", new Uint8Array([0x61, 0xff, 0x62]))).toBe(false);
    expect(check("text/plain", new Uint8Array([0xed, 0xa0, 0x80]))).toBe(false);
    expect(check("text/plain", enc("Café, naïve, 日本"))).toBe(true);
  });
});

describe("FU-41 and FU-43 content checks never throw, and never read outside the buffer", () => {
  const TYPES = [...SAMPLES.map((row) => row.type), "image/svg+xml", "application/zip"];

  it("FU-41 500 seeded random and truncated inputs get a boolean answer and no read past their buffer", () => {
    const random = seeded(0x5eed);
    const randomBytes = (length: number) =>
      Uint8Array.from({ length }, () => Math.floor(random() * 256));
    for (let i = 0; i < 500; i += 1) {
      const type = TYPES[Math.floor(random() * TYPES.length)] ?? "application/pdf";
      const sample = SAMPLES.find((row) => row.type === type)?.sample ?? randomBytes(64);
      let bytes: Uint8Array;
      if (i % 3 === 0) {
        bytes = randomBytes(Math.floor(random() * 300));
      } else if (i % 3 === 1) {
        // A truncated genuine sample: every prefix length is reachable.
        bytes = sample.slice(0, Math.floor(random() * (sample.length + 1)));
      } else {
        bytes = sample.slice();
        const flips = 1 + Math.floor(random() * 4);
        for (let flip = 0; flip < flips && bytes.length > 0; flip += 1) {
          bytes[Math.floor(random() * bytes.length)] = Math.floor(random() * 256);
        }
      }
      const plan = readPlan(type);
      const head = bytes.slice(0, Math.min(bytes.length, plan?.head ?? SIGNATURE_WINDOW_BYTES));
      const tail =
        plan === null || plan.tail === 0
          ? new Uint8Array(0)
          : bytes.slice(Math.max(0, bytes.length - plan.tail));
      let answer: unknown;
      expect(() => {
        answer = checkContent(type, {
          size: bytes.length,
          head: guarded(head),
          tail: guarded(tail),
        });
      }, `case ${i} ${type}`).not.toThrow();
      expect(typeof answer, `case ${i} ${type}`).toBe("boolean");
    }
  });
});
