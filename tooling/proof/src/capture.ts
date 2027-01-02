import type { Page, Response } from "@playwright/test";

import type { SecretStore } from "./secrets.js";

// The admin's own readers are readTotpStart and readBackupCodes in apps/admin/src/second-factor.tsx.
// These read the same shapes. An unexpected shape throws without quoting the body.

export const TOTP_START_PATH = "/v1/auth/second-factor/totp/start";
export const TOTP_CONFIRM_PATH = "/v1/auth/second-factor/totp/confirm";
export const BACKUP_CODES_PATH = "/v1/auth/second-factor/backup-codes";

export class CaptureError extends Error {
  constructor(what: string) {
    super(`unexpected response shape: ${what}`);
    this.name = "CaptureError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function parseTotpStart(body: unknown): string {
  if (!isRecord(body)) {
    throw new CaptureError("totp start");
  }
  const secret = nonEmpty(body.secret);
  if (secret === undefined || nonEmpty(body.otpauthUri) === undefined) {
    throw new CaptureError("totp start");
  }
  return secret;
}

export function parseBackupCodes(body: unknown): string[] {
  if (!isRecord(body) || !Array.isArray(body.backupCodes)) {
    throw new CaptureError("totp confirm");
  }
  const codes: string[] = [];
  for (const item of body.backupCodes as unknown[]) {
    const code = nonEmpty(item);
    if (code === undefined) {
      throw new CaptureError("totp confirm");
    }
    codes.push(code);
  }
  if (codes.length === 0) {
    throw new CaptureError("totp confirm");
  }
  return codes;
}

function isPost(response: Response, path: string): boolean {
  return response.request().method() === "POST" && response.url().endsWith(path);
}

/** Starts listening, runs the step that triggers the call, and reads the answer. */
async function bodyOf(page: Page, path: string, trigger: () => Promise<void>): Promise<unknown> {
  const waiting = page.waitForResponse((response) => isPost(response, path));
  try {
    await trigger();
  } catch (error) {
    waiting.catch(() => undefined);
    throw error;
  }
  return (await waiting).json();
}

export async function captureTotpStart(
  page: Page,
  store: SecretStore,
  identity: string,
  trigger: () => Promise<void>,
): Promise<void> {
  store.setSecret(
    identity,
    "totpSecret",
    parseTotpStart(await bodyOf(page, TOTP_START_PATH, trigger)),
  );
}

export async function captureBackupCodes(
  page: Page,
  store: SecretStore,
  identity: string,
  trigger: () => Promise<void>,
): Promise<void> {
  store.setBackupCodes(identity, parseBackupCodes(await bodyOf(page, TOTP_CONFIRM_PATH, trigger)));
}

/** The new set that replaces the old one, from Settings, Security. */
export async function captureNewBackupCodes(
  page: Page,
  store: SecretStore,
  identity: string,
  trigger: () => Promise<void>,
): Promise<void> {
  store.setBackupCodes(identity, parseBackupCodes(await bodyOf(page, BACKUP_CODES_PATH, trigger)));
}
