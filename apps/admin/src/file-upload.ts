import { post } from "./api";
import { refusalText } from "./writes-off";

export const PDF_MAX_BYTES = 52_428_800;
export const BULLETIN_PDF_PURPOSE = "bulletin_pdf";

export const NOT_A_PDF = "Only PDF files can be uploaded";
export const TOO_LARGE = "The file is larger than 50 MB";

/** Checked in the browser first, so a wrong file never reaches the API. The server checks again. */
export function validatePdf(file: File, maxBytes: number = PDF_MAX_BYTES): string | null {
  if (file.type !== "application/pdf") {
    return NOT_A_PDF;
  }
  if (file.size <= 0) {
    return "The file is empty";
  }
  if (file.size > maxBytes) {
    return maxBytes === PDF_MAX_BYTES
      ? TOO_LARGE
      : `The file is larger than ${String(Math.round(maxBytes / 1_048_576))} MB`;
  }
  return null;
}

const REJECTIONS: Readonly<Record<string, string>> = {
  type: NOT_A_PDF,
  size: TOO_LARGE,
  missing: "The upload did not arrive. Try again.",
  changed: "The file changed while it uploaded. Upload it again.",
};

export const UPLOAD_FAILED = "The file could not be uploaded. Try again.";

export function rejectionMessage(reason: unknown): string {
  return (typeof reason === "string" ? REJECTIONS[reason] : undefined) ?? UPLOAD_FAILED;
}

export interface Presigned {
  readonly uploadId: string;
  readonly url: string;
  readonly fields: Readonly<Record<string, string>>;
}

export type StepOutcome<T> =
  | { readonly kind: "ok"; readonly data: T }
  | { readonly kind: "rejected"; readonly message: string; readonly status?: number }
  | { readonly kind: "error" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function step<T>(
  path: string,
  body: Record<string, unknown>,
  accept: (value: unknown) => T | null,
): Promise<StepOutcome<T>> {
  const response = await post(path, body);
  if (response === "unavailable") {
    return { kind: "error" };
  }
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  if (response.status === 422 && isRecord(parsed) && parsed.error === "file_rejected") {
    return { kind: "rejected", message: rejectionMessage(parsed.reason) };
  }
  const refusal = refusalText(response.status);
  if (refusal !== null) {
    return { kind: "rejected", message: refusal, status: response.status };
  }
  if (response.status !== 200) {
    return { kind: "error" };
  }
  const data = accept(parsed);
  return data === null ? { kind: "error" } : { kind: "ok", data };
}

export function requestUpload(
  communitySlug: string,
  file: File,
  purpose: string = BULLETIN_PDF_PURPOSE,
): Promise<StepOutcome<Presigned>> {
  return step(
    "/v1/files/uploads",
    {
      communitySlug,
      purpose,
      contentType: file.type,
      size: file.size,
    },
    (value) => {
      if (
        !isRecord(value) ||
        typeof value.uploadId !== "string" ||
        typeof value.url !== "string" ||
        !isRecord(value.fields)
      ) {
        return null;
      }
      const fields: Record<string, string> = {};
      for (const [name, field] of Object.entries(value.fields)) {
        if (typeof field !== "string") {
          return null;
        }
        fields[name] = field;
      }
      return { uploadId: value.uploadId, url: value.url, fields };
    },
  );
}

export function completeUpload(
  communitySlug: string,
  uploadId: string,
): Promise<StepOutcome<{ fileId: string }>> {
  return step("/v1/files/uploads/complete", { communitySlug, uploadId }, (value) =>
    isRecord(value) && typeof value.fileId === "string" ? { fileId: value.fileId } : null,
  );
}

export type SendOutcome = "sent" | "cancelled" | "failed";

export interface Sending {
  readonly result: Promise<SendOutcome>;
  cancel(): void;
}

/**
 * Sends the file to the store with the URL and fields the API signed, and nothing else: no token,
 * no extra header. The file goes last, as the store requires.
 */
export function sendToStore(
  presigned: Presigned,
  file: File,
  onProgress: (percent: number) => void,
): Sending {
  const xhr = new XMLHttpRequest();
  const result = new Promise<SendOutcome>((resolve) => {
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    };
    xhr.onload = () => {
      resolve(xhr.status >= 200 && xhr.status < 300 ? "sent" : "failed");
    };
    xhr.onerror = () => {
      resolve("failed");
    };
    xhr.onabort = () => {
      resolve("cancelled");
    };
    const form = new FormData();
    for (const [name, value] of Object.entries(presigned.fields)) {
      form.append(name, value);
    }
    form.append("file", file);
    xhr.open("POST", presigned.url);
    xhr.send(form);
  });
  return {
    result,
    cancel: () => {
      xhr.abort();
    },
  };
}
