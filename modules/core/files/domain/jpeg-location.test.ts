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
