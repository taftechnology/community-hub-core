import { createHash } from "node:crypto";

import type {
  ByteRange,
  CopyInput,
  FilesLogEvent,
  FilesLogger,
  HeadResult,
  ObjectStore,
  PrefixResult,
  PresignGetInput,
  PresignPostInput,
  PresignedPost,
  PublicCopyInput,
  PublicFileCdn,
} from "../ports.js";

interface StoredObject {
  bytes: Uint8Array;
  contentType: string;
  etag: string;
}

export interface StoreCall {
  readonly op: string;
  readonly args: unknown;
}

function etagOf(bytes: Uint8Array, salt: number): string {
  return `"${createHash("md5").update(bytes).update(String(salt)).digest("hex")}"`;
}

/** In-memory ObjectStore. Records every call and can be told to fail. */
export class FakeObjectStore implements ObjectStore {
  readonly calls: StoreCall[] = [];
  readonly objects = new Map<string, StoredObject>();
  readonly publicObjects = new Map<string, StoredObject>();
  failOn = new Set<string>();
  /** Runs once, just before the named operation, then is removed. Lets a test swap an object mid-flow. */
  readonly before = new Map<string, () => void>();
  private counter = 0;

  /** Simulates the browser's upload: puts bytes at a key. */
  put(key: string, bytes: Uint8Array, contentType = "application/pdf"): void {
    this.counter += 1;
    this.objects.set(key, { bytes, contentType, etag: etagOf(bytes, this.counter) });
  }

  callsOf(op: string): StoreCall[] {
    return this.calls.filter((c) => c.op === op);
  }

  private record(op: string, args: unknown): void {
    this.calls.push({ op, args });
    const hook = this.before.get(op);
    if (hook !== undefined) {
      this.before.delete(op);
      hook();
    }
    if (this.failOn.has(op)) {
      throw new Error(`fake_${op}_failed`);
    }
  }

  presignPost(input: PresignPostInput): Promise<PresignedPost> {
    return this.run("presignPost", input, () => ({
      url: "https://files.invalid",
      fields: { key: input.key, "Content-Type": input.contentType },
    }));
  }

  head(key: string): Promise<HeadResult> {
    return this.run("head", { key }, () => {
      const found = this.objects.get(key);
      return found
        ? { status: "found" as const, size: found.bytes.length, etag: found.etag }
        : { status: "missing" as const };
    });
  }

  readPrefix(key: string, bytes: number, ifMatchEtag: string): Promise<PrefixResult> {
    return this.run("readPrefix", { key, bytes, ifMatchEtag }, (): PrefixResult => {
      const found = this.objects.get(key);
      if (!found) {
        throw new Error("fake_no_such_key");
      }
      if (found.etag !== ifMatchEtag) {
        return { status: "changed" };
      }
      return { status: "ok", bytes: found.bytes.slice(0, bytes) };
    });
  }

  async readRange(
    key: string,
    range: ByteRange,
    options: { readonly ifMatchEtag: string },
  ): Promise<PrefixResult> {
    // Refused before the call is recorded, like the adapter: an invalid range is no request.
    if ("start" in range) {
      const valid =
        Number.isSafeInteger(range.start) &&
        Number.isSafeInteger(range.end) &&
        range.start >= 0 &&
        range.end >= range.start;
      if (!valid) {
        throw new Error("fake_range_invalid");
      }
    }
    return this.run(
      "readRange",
      { key, range, ifMatchEtag: options.ifMatchEtag },
      (): PrefixResult => {
        if (typeof options.ifMatchEtag !== "string" || options.ifMatchEtag === "") {
          throw new Error("fake_range_without_etag");
        }
        const found = this.objects.get(key);
        if (!found) {
          throw new Error("fake_no_such_key");
        }
        if (found.etag !== options.ifMatchEtag) {
          return { status: "changed" };
        }
        const length = found.bytes.length;
        const [start, end] =
          "suffix" in range
            ? [Math.max(0, length - range.suffix), length]
            : [range.start, Math.min(range.end + 1, length)];
        return { status: "ok", bytes: found.bytes.slice(start, end) };
      },
    );
  }

  copy(input: CopyInput): Promise<void> {
    return this.run("copy", input, () => {
      const source = this.objects.get(input.fromKey);
      if (!source) {
        throw new Error("fake_no_such_key");
      }
      if (input.ifMatchEtag !== source.etag) {
        throw new Error("fake_precondition_failed");
      }
      this.counter += 1;
      this.objects.set(input.toKey, { ...source, etag: etagOf(source.bytes, this.counter) });
    });
  }

  delete(key: string): Promise<void> {
    return this.run("delete", { key }, () => {
      this.objects.delete(key);
    });
  }

  presignGet(input: PresignGetInput): Promise<string> {
    return this.run("presignGet", input, () => "https://download.invalid/signed");
  }

  putPublicCopy(input: PublicCopyInput): Promise<void> {
    return this.run("putPublicCopy", input, () => {
      const source = this.objects.get(input.fromKey);
      if (!source) {
        throw new Error("fake_no_such_key");
      }
      if (input.ifMatchEtag !== source.etag) {
        throw new Error("fake_precondition_failed");
      }
      this.publicObjects.set(input.toKey, { ...source, contentType: input.contentType });
    });
  }

  deletePublic(key: string): Promise<void> {
    return this.run("deletePublic", { key }, () => {
      this.publicObjects.delete(key);
    });
  }

  private async run<T>(op: string, args: unknown, body: () => T): Promise<T> {
    this.record(op, args);
    return body();
  }
}

export class FakePublicFileCdn implements PublicFileCdn {
  readonly invalidations: (readonly string[])[] = [];
  fail = false;

  async invalidate(paths: readonly string[]): Promise<void> {
    this.invalidations.push([...paths]);
    if (this.fail) {
      throw new Error("fake_invalidate_failed");
    }
  }
}

export class CapturingLogger implements FilesLogger {
  readonly events: FilesLogEvent[] = [];

  log(event: FilesLogEvent): void {
    this.events.push(event);
  }
}

export { jpeg } from "./jpeg.js";
