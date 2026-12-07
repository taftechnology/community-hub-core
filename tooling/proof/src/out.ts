import { cutAtName } from "./diagnostics.js";
import { assertSafe, assertSafeValue, FilterRefusal, refusedKinds } from "./filter.js";

export interface Sink {
  write(text: string): void;
}

export interface Out {
  log(line: string): void;
  error(error: unknown, step: string): void;
  /** Filtered JSON for a report. Throws a FilterRefusal if any field would leak. */
  json(value: unknown): string;
}

/** Class name and step only: the replacement for any error whose message the filter refuses. */
export function describeError(error: unknown, step: string): string {
  const safeStep = refusedKinds(step).length === 0 ? step : "unknown-step";
  const name = error instanceof Error ? error.constructor.name : "Thrown";
  // Only the first line, cut before any locator text: Playwright echoes fill values and names.
  const message = cutAtName(
    (error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0] ?? "",
  );
  const head = `${refusedKinds(name).length === 0 ? name : "Error"} at ${safeStep}`;
  if (refusedKinds(message).length > 0 || message === "") {
    return head;
  }
  return `${head}: ${message}`;
}

/** The only way the harness prints. Every line, report field and error message passes the filter. */
export function createOut(sinks?: { stdout?: Sink; stderr?: Sink }): Out {
  const stdout: Sink = sinks?.stdout ?? { write: (text) => process.stdout.write(text) };
  const stderr: Sink = sinks?.stderr ?? { write: (text) => process.stderr.write(text) };
  return {
    log(line) {
      const kinds = refusedKinds(line);
      stdout.write(kinds.length === 0 ? `${line}\n` : `[line withheld: ${kinds.join(", ")}]\n`);
    },
    error(error, step) {
      const text = describeError(error, step);
      stderr.write(`${assertSafe(text)}\n`);
    },
    json(value) {
      assertSafeValue(value);
      return JSON.stringify(value, null, 2);
    },
  };
}

export { FilterRefusal };
