// The app's answers to a form, as core's answers (spec 2026-12-17-mobile-compat-router, "Form
// submissions from the app"). A pure function: the router reads the form's published definition,
// then this maps the keys. The app sends `field_<key>`; a name question sends `field_<key>_first`
// and `_last`; a checkbox sends a list; a repeater sends rows; a consent sends a boolean or 1/0.
// Core's own answer check follows, so a value that does not fit is refused there, not here.

type Option = { readonly value: string; readonly label: string };
type Column = {
  readonly key: string;
  readonly type: string;
  readonly options?: readonly Option[];
};
export type MappableField = {
  readonly key: string;
  readonly type: string;
  readonly options?: readonly Option[];
  readonly columns?: readonly Column[];
  readonly fields?: readonly MappableField[];
};

export const APP_KEY_PREFIX = "field_";

/** Every question of a definition in order, descending into sections. */
function questions(fields: readonly MappableField[]): MappableField[] {
  const out: MappableField[] = [];
  for (const field of fields) {
    if (field.type === "section") {
      out.push(...questions(field.fields ?? []));
    } else if (field.type !== "title") {
      out.push(field);
    }
  }
  return out;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function text(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value.trim() === "" ? undefined : value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

/** The option's value for what the app sent: the app shows labels, so a label maps to its value. */
function optionValue(options: readonly Option[] | undefined, sent: string): string {
  if (options === undefined) {
    return sent;
  }
  const byLabel = options.find((option) => option.label === sent);
  if (byLabel !== undefined) {
    return byLabel.value;
  }
  return sent;
}

function bool(value: unknown): boolean | undefined {
  if (typeof value === "boolean") {
    return value;
  }
  if (value === 1 || value === "1" || value === "true" || value === "on") {
    return true;
  }
  if (value === 0 || value === "0" || value === "false" || value === "off" || value === "") {
    return false;
  }
  return undefined;
}

function listOf(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) {
    return value;
  }
  if (isRecord(value)) {
    // A flat body builds `a[0]`, `a[1]` as object keys.
    return Object.keys(value)
      .sort((x, y) => Number(x) - Number(y))
      .map((key) => value[key]);
  }
  const single = text(value);
  return single === undefined ? undefined : [single];
}

function repeaterRows(field: MappableField, value: unknown): Record<string, unknown>[] | undefined {
  const rows = listOf(value);
  if (rows === undefined) {
    return undefined;
  }
  const columns = field.columns ?? [];
  const out: Record<string, unknown>[] = [];
  for (const row of rows) {
    if (!isRecord(row)) {
      continue;
    }
    const mapped: Record<string, unknown> = {};
    for (const column of columns) {
      const cell = text(row[column.key]);
      if (cell !== undefined) {
        mapped[column.key] = column.type === "dropdown" ? optionValue(column.options, cell) : cell;
      }
    }
    // A blank row is left out, as the app does.
    if (Object.keys(mapped).length > 0) {
      out.push(mapped);
    }
  }
  return out;
}

/**
 * Maps the app's `data` to core's answers by field key. A key the form does not know is dropped
 * (the app never sends one; a made-up key is not the visitor's answer). A blank text answer is
 * left out, so core judges an optional field as unanswered.
 */
export function mapAppAnswers(
  fields: readonly MappableField[],
  data: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const answers: Record<string, unknown> = {};
  for (const field of questions(fields)) {
    const name = `${APP_KEY_PREFIX}${field.key}`;
    switch (field.type) {
      case "name": {
        const nested = isRecord(data[name]) ? (data[name] as Record<string, unknown>) : {};
        const first = text(data[`${name}_first`] ?? nested["first"]);
        const last = text(data[`${name}_last`] ?? nested["last"]);
        if (first !== undefined || last !== undefined) {
          answers[field.key] = { first: first ?? "", last: last ?? "" };
        }
        break;
      }
      case "checkbox": {
        const list = listOf(data[name] ?? data[`${name}[]`]);
        if (list !== undefined) {
          answers[field.key] = list
            .map((item) => text(item))
            .filter((item): item is string => item !== undefined)
            .map((item) => optionValue(field.options, item));
        }
        break;
      }
      case "consent": {
        const value = bool(data[name]);
        if (value !== undefined) {
          answers[field.key] = value;
        }
        break;
      }
      case "repeater": {
        const rows = repeaterRows(field, data[name]);
        if (rows !== undefined) {
          answers[field.key] = rows;
        }
        break;
      }
      case "dropdown":
      case "radio": {
        const value = text(data[name]);
        if (value !== undefined) {
          answers[field.key] = optionValue(field.options, value);
        }
        break;
      }
      case "file":
        // The app cannot upload: a file field is never projected from the app's data.
        break;
      default: {
        const value = text(data[name]);
        if (value !== undefined) {
          answers[field.key] = value;
        }
      }
    }
  }
  return answers;
}

/**
 * Builds the same `data` object from a flat multipart body: `a`, `a[]`, and `a[i][col]`. A file
 * part is reported, never read. Anything that is not a plain string field is dropped.
 */
export function dataFromFlatEntries(entries: Iterable<readonly [string, unknown]>): {
  data: Record<string, unknown>;
  hasFile: boolean;
} {
  const data: Record<string, unknown> = {};
  let hasFile = false;
  for (const [key, value] of entries) {
    if (typeof value !== "string") {
      hasFile = true;
      continue;
    }
    const rowCell = /^([^[\]]+)\[(\d{1,3})\]\[([^[\]]+)\]$/.exec(key);
    if (rowCell !== null) {
      const [, base, index, column] = rowCell as unknown as [string, string, string, string];
      const rows = isRecord(data[base]) ? (data[base] as Record<string, unknown>) : {};
      const row = isRecord(rows[index]) ? (rows[index] as Record<string, unknown>) : {};
      row[column] = value;
      rows[index] = row;
      data[base] = rows;
      continue;
    }
    if (key.endsWith("[]")) {
      const base = key.slice(0, -2);
      const list = Array.isArray(data[base]) ? (data[base] as unknown[]) : [];
      list.push(value);
      data[base] = list;
      continue;
    }
    data[key] = value;
  }
  return { data, hasFile };
}
