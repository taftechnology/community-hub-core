/**
 * Whether a JPEG's headers name a place (spec 2026-12-25-event-images): the location directory of
 * its EXIF, or a GPS property in its XMP. "unreadable" means the headers could not be walked to the
 * picture data in the bytes given, so nothing can be said about the file and it is not accepted.
 */
export type JpegLocation = "none" | "location" | "unreadable";

const GPS_DIRECTORY_TAG = 0x8825;
const APP1 = 0xe1;
const START_OF_SCAN = 0xda;
// A camera writes two directories. Far more than that is not walked.
const MAX_DIRECTORIES = 16;
const EXIF = "Exif\0\0";
const XMP = ["http://ns.adobe.com/xap/1.0/\0", "http://ns.adobe.com/xmp/extension/\0"];

const latin1 = new TextDecoder("latin1");

function exif(tiff: Uint8Array): JpegLocation {
  const order = latin1.decode(tiff.subarray(0, 2));
  if (tiff.length < 8 || (order !== "II" && order !== "MM")) {
    return "unreadable";
  }
  const little = order === "II";
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  if (view.getUint16(2, little) !== 42) {
    return "unreadable";
  }
  // Each directory names the next: a camera's thumbnail has its own, after the main one.
  const seen = new Set<number>();
  let directory = view.getUint32(4, little);
  do {
    if (
      directory < 8 ||
      directory + 2 > tiff.length ||
      seen.has(directory) ||
      seen.size === MAX_DIRECTORIES
    ) {
      return "unreadable";
    }
    seen.add(directory);
    const entries = view.getUint16(directory, little);
    const after = directory + 2 + entries * 12;
    if (after > tiff.length) {
      return "unreadable";
    }
    for (let i = 0; i < entries; i += 1) {
      if (view.getUint16(directory + 2 + i * 12, little) === GPS_DIRECTORY_TAG) {
        return "location";
      }
    }
    // Some writers stop at the last entry, with no next offset: there is nothing to follow.
    directory = after + 4 > tiff.length ? 0 : view.getUint32(after, little);
  } while (directory !== 0);
  return "none";
}

function app1(body: Uint8Array): JpegLocation {
  const text = latin1.decode(body);
  if (text.startsWith(EXIF)) {
    return exif(body.subarray(EXIF.length));
  }
  return XMP.some((name) => text.startsWith(name)) && /GPS(Latitude|Longitude)/.test(text)
    ? "location"
    : "none";
}

export function jpegLocation(bytes: Uint8Array): JpegLocation {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return "unreadable";
  }
  let at = 2;
  while (at + 1 < bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1] as number;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === START_OF_SCAN) {
      return "none";
    }
    // Every other marker before the picture data carries a length.
    const length = ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0);
    const end = at + 2 + length;
    if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd9) || length < 2 || end > bytes.length) {
      return "unreadable";
    }
    if (marker === APP1) {
      const found = app1(bytes.subarray(at + 4, end));
      if (found !== "none") {
        return found;
      }
    }
    at = end;
  }
  return "unreadable";
}
