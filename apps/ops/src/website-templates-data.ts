import {
  TEMPLATE_COVER_MAX_BYTES,
  TEMPLATE_PIECE_BYTES,
  templatePieceCount,
} from "@community-hub/contracts/website-template-limits";
import type {
  OpsWebsiteTemplatesListResponse,
  OpsWebsiteTemplatePieceBody,
  OpsWebsiteTemplateStartBody,
  OpsWebsiteTemplateUpdateBody,
} from "@community-hub/contracts/website-templates";

import { errorCode } from "./operator-form.js";
import type { SessionClient, SessionResult } from "./session.js";

const START_PATH = "/v1/ops/website-templates/start";
const PIECE_PATH = "/v1/ops/website-templates/piece";
const FINISH_PATH = "/v1/ops/website-templates/finish";
const UPDATE_PATH = "/v1/ops/website-templates/update";
const DELETE_PATH = "/v1/ops/website-templates/delete";

const MAX_COVER_WIDTH = 1200;
const TRIES = 3;
const TRY_AGAIN_MS = 1_000;

export type UploadOutcome =
  | "uploaded"
  | "ended"
  | "busy"
  | "not_set_up"
  | "forbidden"
  | "file_invalid"
  | "cover_invalid"
  | "stopped";

export type ChangeOutcome = Exclude<UploadOutcome, "uploaded"> | "done" | "not_found";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// The API parses every answer with its own schema. These only keep a malformed one off the screen.
export function readTemplates(body: unknown): OpsWebsiteTemplatesListResponse | undefined {
  const ok =
    isObject(body) &&
    typeof body.setUp === "boolean" &&
    Array.isArray(body.templates) &&
    body.templates.every(
      (t) =>
        isObject(t) &&
        typeof t.id === "string" &&
        typeof t.name === "string" &&
        typeof t.fileName === "string" &&
        typeof t.state === "string",
    );
  return ok ? (body as OpsWebsiteTemplatesListResponse) : undefined;
}

export function readCover(body: unknown): Blob | undefined {
  return isObject(body) && typeof body.cover === "string"
    ? new Blob([Uint8Array.from(atob(body.cover), (char) => char.charCodeAt(0))])
    : undefined;
}

function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = reader.result as string;
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.onerror = () => reject(new Error("unreadable"));
    reader.readAsDataURL(blob);
  });
}

/** A JPEG small enough to keep with the template. Undefined when the file isn't a readable picture. */
export async function shrinkCover(file: Blob): Promise<Blob | undefined> {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_COVER_WIDTH / bitmap.width);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (context === null) return undefined;
    // A JPEG has no see-through parts: they would turn black.
    context.fillStyle = "white";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    for (const quality of [0.85, 0.6, 0.3]) {
      const jpeg = await new Promise<Blob | null>((resolve) => {
        canvas.toBlob(resolve, "image/jpeg", quality);
      });
      if (jpeg !== null && jpeg.size <= TEMPLATE_COVER_MAX_BYTES) return jpeg;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function refusalOf(res: SessionResult): Exclude<UploadOutcome, "uploaded"> {
  if (res.kind === "ended") return "ended";
  if (res.kind !== "response") return "stopped";
  if (res.status === 403) return "forbidden";
  const code = errorCode(res.body);
  return code === "busy" ||
    code === "not_set_up" ||
    code === "file_invalid" ||
    code === "cover_invalid"
    ? code
    : "stopped";
}

function changed(res: SessionResult): ChangeOutcome {
  if (res.kind === "response" && res.status === 204) return "done";
  return res.kind === "response" && res.status === 404 ? "not_found" : refusalOf(res);
}

/** `cover` is a new picture, null to take it away, or undefined to leave it. */
export async function updateTemplate(
  client: Pick<SessionClient, "authedPost">,
  {
    cover,
    ...rest
  }: Omit<OpsWebsiteTemplateUpdateBody, "cover"> & { cover: Blob | null | undefined },
): Promise<ChangeOutcome> {
  const body: OpsWebsiteTemplateUpdateBody =
    cover === undefined ? rest : { ...rest, cover: cover && (await toBase64(cover)) };
  return changed(await client.authedPost(UPDATE_PATH, body));
}

export async function deleteTemplate(
  client: Pick<SessionClient, "authedPost">,
  id: string,
): Promise<ChangeOutcome> {
  const outcome = changed(await client.authedPost(DELETE_PATH, { id }));
  // Gone is what was asked for: another operator, or a try whose answer was lost.
  return outcome === "not_found" ? "done" : outcome;
}

/** Sends the zip piece by piece. A template is added only by the last call, so any stop is clean. */
export async function uploadTemplate(
  client: Pick<SessionClient, "authedPost">,
  input: { file: File; name: string; cover: Blob | null },
  { signal, onProgress }: { signal: AbortSignal; onProgress: (sent: number) => void },
): Promise<UploadOutcome> {
  // The server takes the same piece, or the same finish, twice, so a lost answer is asked for again.
  async function repeated(path: string, body: unknown): Promise<SessionResult> {
    for (let left = TRIES - 1; ; left -= 1) {
      const res = await client.authedPost(path, body);
      const lost = res.kind === "network" || (res.kind === "response" && res.status === 503);
      if (!lost || left === 0 || signal.aborted) return res;
      await new Promise((resolve) => setTimeout(resolve, TRY_AGAIN_MS));
    }
  }

  const { file, name } = input;
  try {
    const started = await client.authedPost(START_PATH, {
      name,
      // The name is only shown, so a long one is cut rather than refused.
      fileName: file.name.slice(-200),
      sizeBytes: file.size,
      cover: input.cover === null ? null : await toBase64(input.cover),
    } satisfies OpsWebsiteTemplateStartBody);
    const id =
      started.kind === "response" && started.status === 201 && isObject(started.body)
        ? started.body.id
        : undefined;
    if (typeof id !== "string") return refusalOf(started);

    const pieces = templatePieceCount(file.size);
    for (let position = 0; position < pieces; position += 1) {
      if (signal.aborted) return "stopped";
      const from = position * TEMPLATE_PIECE_BYTES;
      const bytes = await toBase64(file.slice(from, from + TEMPLATE_PIECE_BYTES));
      const saved = await repeated(PIECE_PATH, {
        id,
        position,
        bytes,
      } satisfies OpsWebsiteTemplatePieceBody);
      if (saved.kind !== "response" || saved.status !== 204) return refusalOf(saved);
      onProgress((position + 1) / pieces);
    }
    if (signal.aborted) return "stopped";
    const finished = await repeated(FINISH_PATH, { id });
    return finished.kind === "response" && finished.status === 204
      ? "uploaded"
      : refusalOf(finished);
  } catch {
    // The file changed or was moved while it was being read.
    return "file_invalid";
  }
}
