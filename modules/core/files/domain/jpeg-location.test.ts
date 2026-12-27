import { describe, expect, it } from "vitest";

import { exifSegment, GPS_TAG, jpeg, ORIENTATION_TAG, xmpSegment } from "../test-support/jpeg.js";
import { jpegLocation } from "./jpeg-location.js";

describe("jpegLocation", () => {
  it("finds the location tag in either byte order", () => {
    for (const order of ["II", "MM"] as const) {
      const bytes = jpeg(exifSegment([ORIENTATION_TAG, GPS_TAG], order));
      expect(jpegLocation(bytes), order).toBe("location");
    }
  });

  it("passes a picture with no location", () => {
    expect(jpegLocation(jpeg())).toBe("none");
    for (const order of ["II", "MM"] as const) {
      expect(jpegLocation(jpeg(exifSegment([ORIENTATION_TAG], order))), order).toBe("none");
    }
    expect(jpegLocation(jpeg(xmpSegment("<x:xmpmeta/>")))).toBe("none");
  });

  it("finds a location written as XMP", () => {
    const bytes = jpeg(xmpSegment('<rdf:Description exif:GPSLatitude="33,52S"/>'));
    expect(jpegLocation(bytes)).toBe("location");
  });

  /** An EXIF segment of several directories, each pointing at the next. */
  function chain(
    order: "II" | "MM",
    directories: readonly (readonly number[])[],
    last: number | "cut" = 0,
  ): number[] {
    const u16 = (v: number) => (order === "II" ? [v & 0xff, v >> 8] : [v >> 8, v & 0xff]);
    const u32 = (v: number) =>
      order === "II"
        ? [...u16(v & 0xffff), ...u16(v >>> 16)]
        : [...u16(v >>> 16), ...u16(v & 0xffff)];
    const tiff = [...(order === "II" ? [0x49, 0x49] : [0x4d, 0x4d]), ...u16(42), ...u32(8)];
    directories.forEach((tags, index) => {
      tiff.push(...u16(tags.length));
      tiff.push(...tags.flatMap((tag) => [...u16(tag), ...u16(4), ...u32(1), ...u32(0)]));
      if (index < directories.length - 1) {
        tiff.push(...u32(tiff.length + 4));
      } else if (last !== "cut") {
        tiff.push(...u32(last));
      }
    });
    const body = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
    return [0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body];
  }

  it("finds a location in a later directory, in either byte order", () => {
    for (const order of ["II", "MM"] as const) {
      const second = chain(order, [[ORIENTATION_TAG], [GPS_TAG]]);
      expect(jpegLocation(jpeg(second)), order).toBe("location");
      const third = chain(order, [[ORIENTATION_TAG], [ORIENTATION_TAG], [GPS_TAG]]);
      expect(jpegLocation(jpeg(third)), order).toBe("location");
      const clean = chain(order, [[ORIENTATION_TAG], [ORIENTATION_TAG]]);
      expect(jpegLocation(jpeg(clean)), order).toBe("none");
    }
  });

  it("ends the walk when the segment stops right after a directory's entries", () => {
    expect(jpegLocation(jpeg(chain("II", [[ORIENTATION_TAG]], "cut")))).toBe("none");
    expect(jpegLocation(jpeg(chain("II", [[GPS_TAG]], "cut")))).toBe("location");
  });

  it("cannot read a next directory that is out of range, or a loop", () => {
    // Past the end, inside the header, and back to the first directory.
    for (const next of [0xffff, 4, 8]) {
      const bytes = jpeg(chain("II", [[ORIENTATION_TAG]], next));
      expect(jpegLocation(bytes), String(next)).toBe("unreadable");
    }
    const many = chain(
      "II",
      Array.from({ length: 40 }, () => [ORIENTATION_TAG]),
    );
    expect(jpegLocation(jpeg(many))).toBe("unreadable");
  });

  it("cannot read a file cut off before the picture data", () => {
    const whole = jpeg(exifSegment([ORIENTATION_TAG, GPS_TAG]));
    for (const length of [2, 3, 10, 21, 30, 40, 50]) {
      expect(jpegLocation(whole.slice(0, length)), String(length)).toBe("unreadable");
    }
  });

  it("cannot read nonsense", () => {
    const badTiff = [0xff, 0xe1, 0, 12, 0x45, 0x78, 0x69, 0x66, 0, 0, 1, 2, 3, 4];
    const badOffset = [...exifSegment([GPS_TAG])];
    // The offset of the first directory, pointed far past the end of the segment.
    badOffset.fill(0xff, 14, 18);
    for (const bytes of [
      new Uint8Array(0),
      new Uint8Array([1, 2, 3, 4]),
      new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]),
      new Uint8Array([0xff, 0xd8, 0x00, 0x01]),
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      jpeg(badTiff),
      jpeg(badOffset),
    ]) {
      expect(jpegLocation(bytes)).toBe("unreadable");
    }
  });
});
