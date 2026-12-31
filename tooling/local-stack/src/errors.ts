/**
 * Typed failures the rehearsal CLI maps to a short code: `openssl` and
 * `docker` for a missing tool, `port-busy` for a host port in use,
 * `proxy-config` for a proxy asked to do something it must never do,
 * `hostname` for a stack asked to serve a name that is not `.localhost`,
 * `community` for a second community the product's own rules refused, and
 * `jellycube` for part of a set of Jellycube settings.
 */
export type LocalStackErrorCode =
  "openssl" | "docker" | "port-busy" | "proxy-config" | "hostname" | "community" | "jellycube";

export class LocalStackError extends Error {
  readonly code: LocalStackErrorCode;
  /** The host port, for `port-busy`. */
  readonly port: number | undefined;

  constructor(code: LocalStackErrorCode, message: string, port?: number) {
    super(message);
    this.name = "LocalStackError";
    this.code = code;
    this.port = port;
  }
}
