// JPEG bytes built in code for the location check: headers only, no real picture.

const ASCII = (text: string): number[] => [...new TextEncoder().encode(text)];

const segment = (marker: number, body: readonly number[]): number[] => [
  0xff,
  marker,
  (body.length + 2) >> 8,
  (body.length + 2) & 0xff,
  ...body,
];

/** An APP1 Exif segment whose first directory holds the given tags, each with a zero value. */
export function exifSegment(tags: readonly number[], order: "II" | "MM" = "II"): number[] {
  const u16 = (v: number) => (order === "II" ? [v & 0xff, v >> 8] : [v >> 8, v & 0xff]);
  const u32 = (v: number) =>
    order === "II"
      ? [...u16(v & 0xffff), ...u16(v >>> 16)]
      : [...u16(v >>> 16), ...u16(v & 0xffff)];
  const tiff = [
    ...ASCII(order),
    ...u16(42),
    ...u32(8),
    ...u16(tags.length),
    ...tags.flatMap((tag) => [...u16(tag), ...u16(4), ...u32(1), ...u32(0)]),
    ...u32(0),
  ];
  return segment(0xe1, [...ASCII("Exif"), 0, 0, ...tiff]);
}

export function xmpSegment(xml: string): number[] {
  return segment(0xe1, [...ASCII("http://ns.adobe.com/xap/1.0/"), 0, ...ASCII(xml)]);
}

/** A JPEG: the start marker, the given segments, a scan header and the end marker. */
export function jpeg(...segments: readonly (readonly number[])[]): Uint8Array {
  return new Uint8Array([
    0xff,
    0xd8,
    ...segment(0xe0, [...ASCII("JFIF"), 0, 1, 2, 0, 0, 1, 0, 1, 0, 0]),
    ...segments.flat(),
    ...segment(0xda, [1, 1, 0, 0, 63, 0]),
    0x12,
    0x34,
    0xff,
    0xd9,
  ]);
}

export const GPS_TAG = 0x8825;
export const ORIENTATION_TAG = 0x0112;
