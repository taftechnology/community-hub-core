/**
 * Typed failures the rehearsal CLI maps to a short code: `openssl` and
 * `docker` for a missing tool, `port-busy` for a host port in use, and
 * `proxy-config` for a proxy asked to do something it must never do.
 */
export type LocalStackErrorCode = "openssl" | "docker" | "port-busy" | "proxy-config";

export class LocalStackError extends Error {
  readonly code: LocalStackErrorCode;

  constructor(code: LocalStackErrorCode, message: string) {
    super(message);
    this.name = "LocalStackError";
    this.code = code;
  }
}
