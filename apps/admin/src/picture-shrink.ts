// A picture for the web, redrawn in the browser before it is sent. The redraw keeps only the
// pixels, so where a photo was taken stays on the person's device.

export const PICTURE_SOURCE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export const PICTURE_SOURCE_MAX_BYTES = 25 * 1024 * 1024;
export const PICTURE_MAX_SIDE = 2000;
export const PICTURE_MAX_BYTES = 2 * 1024 * 1024;

export const PICTURE_UNREADABLE = "This picture can't be opened. Use a PNG, JPEG or WebP.";
export const PICTURE_TOO_LARGE = "This picture is larger than 25 MB. Choose a smaller one.";

export type Shrunk =
  | { readonly kind: "ok"; readonly file: File }
  | { readonly kind: "refused"; readonly message: string };

const QUALITIES = [0.9, 0.8, 0.7, 0.6];

async function redraw(source: File): Promise<Blob | null> {
  const image = await createImageBitmap(source, { imageOrientation: "from-image" });
  try {
    const canvas = document.createElement("canvas");
    let side = Math.min(PICTURE_MAX_SIDE, Math.max(image.width, image.height));
    while (side >= 1) {
      const scale = side / Math.max(image.width, image.height);
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      const context = canvas.getContext("2d");
      if (context === null) {
        return null;
      }
      // JPEG has no transparency: without this a clear background turns black.
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      for (const quality of QUALITIES) {
        const blob = await new Promise<Blob | null>((done) => {
          canvas.toBlob(done, "image/jpeg", quality);
        });
        if (blob === null || blob.type !== "image/jpeg") {
          return null;
        }
        if (blob.size <= PICTURE_MAX_BYTES) {
          return blob;
        }
      }
      side = Math.floor(side * 0.8);
    }
    return null;
  } finally {
    image.close();
  }
}

// One at a time: a dozen large photos decoded at once can end a phone's tab.
let queue: Promise<unknown> = Promise.resolve();

/** The chosen file as a JPEG within the limits, under a name that says nothing about it. */
export function shrinkPicture(source: File): Promise<Shrunk> {
  const refused = (message: string): Shrunk => ({ kind: "refused", message });
  if (!(PICTURE_SOURCE_TYPES as readonly string[]).includes(source.type)) {
    return Promise.resolve(refused(PICTURE_UNREADABLE));
  }
  if (source.size > PICTURE_SOURCE_MAX_BYTES) {
    return Promise.resolve(refused(PICTURE_TOO_LARGE));
  }
  const next = queue.then(async (): Promise<Shrunk> => {
    try {
      const blob = await redraw(source);
      return blob === null
        ? refused(PICTURE_UNREADABLE)
        : { kind: "ok", file: new File([blob], "picture.jpg", { type: "image/jpeg" }) };
    } catch {
      return refused(PICTURE_UNREADABLE);
    }
  });
  queue = next;
  return next;
}
