const ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** What a failure is logged as: its class name and nothing else it carries. */
export function errorClassFor(error: unknown): string {
  if (error instanceof Error) {
    const name: unknown = error.name;
    return typeof name === "string" && ERROR_CLASS.test(name) ? name : "Error";
  }
  return "NonError";
}
