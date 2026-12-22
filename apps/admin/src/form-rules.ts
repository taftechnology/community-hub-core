import {
  FIELD_TYPE_LABELS,
  RULE_OPERATORS,
  type BuilderField,
  type FieldType,
  type RuleOperator,
} from "./forms-api";

// Show-when rules in the builder. Pure: no state, no request. The service validates the same rules
// at save and publish; these checks refuse a change before it is made, with a message that names
// the other element. A refusal is keyed on the element the person can go to from the summary.

export interface Refusal {
  readonly key: string;
  readonly message: string;
}

/** The types a rule may read: a choice, a checklist, or a consent. */
const SOURCE_TYPES: readonly FieldType[] = ["dropdown", "radio", "checkbox", "consent"];

/** Every field in form order: a section, then the fields inside it. Repeater columns are not fields. */
export function everyField(fields: readonly BuilderField[]): BuilderField[] {
  return fields.flatMap((field) => [field, ...everyField(field.fields)]);
}

/** Maps the field with this key (at any depth) to `change`; a null result removes it. */
export function mapField(
  fields: readonly BuilderField[],
  key: string,
  change: (field: BuilderField) => BuilderField | null,
): BuilderField[] {
  const out: BuilderField[] = [];
  for (const field of fields) {
    if (field.key === key) {
      const next = change(field);
      if (next !== null) {
        out.push(next);
      }
      continue;
    }
    out.push(
      field.fields.length > 0 ? { ...field, fields: mapField(field.fields, key, change) } : field,
    );
  }
  return out;
}

export function labelOf(field: BuilderField): string {
  return field.label === "" ? FIELD_TYPE_LABELS[field.type] : field.label;
}

/** A checklist with options answers a list; every other source answers one value (or yes or no). */
export function ruleOperatorFor(field: BuilderField): RuleOperator {
  return field.type === "checkbox" && field.options.length > 0
    ? RULE_OPERATORS.multi
    : RULE_OPERATORS.choice;
}

/** Consent, and a checkbox with no options, answer yes or no. */
function answersYesNo(field: BuilderField): boolean {
  return field.type === "consent" || (field.type === "checkbox" && field.options.length === 0);
}

/** The values a rule on this source may name: its options, or Yes and No. */
export function ruleValuesFor(field: BuilderField): { value: string; label: string }[] {
  if (answersYesNo(field)) {
    return [
      { value: "yes", label: "Yes" },
      { value: "no", label: "No" },
    ];
  }
  return field.options.map((option) => ({ value: option.value, label: option.label }));
}

function isSourceCandidate(field: BuilderField): boolean {
  return SOURCE_TYPES.includes(field.type) && field.classification !== "restricted";
}

/** The fields a rule on the element with this key may name: earlier in form order, allowed, not restricted. */
export function sourcesFor(fields: readonly BuilderField[], key: string): BuilderField[] {
  const flat = everyField(fields);
  const at = flat.findIndex((field) => field.key === key);
  if (at < 0) {
    return [];
  }
  return flat.slice(0, at).filter(isSourceCandidate);
}

/** Elements whose rule names a source that is not earlier in form order (or names itself). */
function orderViolations(
  fields: readonly BuilderField[],
): { dependant: BuilderField; source: BuilderField }[] {
  const flat = everyField(fields);
  const position = new Map(flat.map((field, index) => [field.key, index]));
  const out: { dependant: BuilderField; source: BuilderField }[] = [];
  for (const dependant of flat) {
    const rule = dependant.visibleWhen;
    if (rule === undefined) {
      continue;
    }
    const source = flat.find((field) => field.key === rule.field);
    if (source === undefined) {
      continue;
    }
    if (position.get(source.key)! >= position.get(dependant.key)!) {
      out.push({ dependant, source });
    }
  }
  return out;
}

/** The elements whose rule names this one, in the fields given. */
function dependantsOf(fields: readonly BuilderField[], key: string): BuilderField[] {
  return everyField(fields).filter(
    (field) => field.key !== key && field.visibleWhen?.field === key,
  );
}

/** One message per element: the first one wins. */
function refusalsOf(entries: readonly Refusal[]): Refusal[] {
  const seen = new Map<string, Refusal>();
  for (const entry of entries) {
    if (!seen.has(entry.key)) {
      seen.set(entry.key, entry);
    }
  }
  return [...seen.values()];
}

/** A move is refused when it makes a new rule break its order. Rules that already broke are not the move's fault. */
export function checkMove(
  before: readonly BuilderField[],
  after: readonly BuilderField[],
): Refusal[] {
  const existing = new Set(
    orderViolations(before).map(({ dependant, source }) => `${dependant.key}>${source.key}`),
  );
  const entries: Refusal[] = [];
  for (const { dependant, source } of orderViolations(after)) {
    if (existing.has(`${dependant.key}>${source.key}`)) {
      continue;
    }
    entries.push(
      {
        key: dependant.key,
        message: `"${labelOf(dependant)}" is shown only when "${labelOf(source)}" is answered, so it must come after "${labelOf(source)}".`,
      },
      {
        key: source.key,
        message: `"${labelOf(source)}" is the source for "${labelOf(dependant)}", so it must come before "${labelOf(dependant)}".`,
      },
    );
  }
  return refusalsOf(entries);
}

/** A delete is refused when a field that stays names a source that goes. Deleting a dependant is fine. */
export function checkRemove(
  before: readonly BuilderField[],
  after: readonly BuilderField[],
): Refusal[] {
  const remaining = new Set(everyField(after).map((field) => field.key));
  const gone = everyField(before).filter((field) => !remaining.has(field.key));
  const entries: Refusal[] = [];
  for (const dependant of everyField(after)) {
    const rule = dependant.visibleWhen;
    if (rule === undefined) {
      continue;
    }
    const source = gone.find((field) => field.key === rule.field);
    if (source !== undefined) {
      entries.push({
        key: dependant.key,
        message: `"${labelOf(dependant)}" is shown only when "${labelOf(source)}" is answered. Remove its rule before deleting "${labelOf(source)}".`,
      });
    }
  }
  return refusalsOf(entries);
}

/**
 * A change to one element is refused when a rule depends on it and the change retypes it, restricts
 * it, or removes or renames an option a rule names.
 */
export function checkChange(
  before: readonly BuilderField[],
  after: readonly BuilderField[],
): Refusal[] {
  const previous = new Map(everyField(before).map((field) => [field.key, field]));
  const entries: Refusal[] = [];
  for (const field of everyField(after)) {
    const was = previous.get(field.key);
    if (was === undefined) {
      continue;
    }
    const dependants = dependantsOf(before, field.key);
    const first = dependants[0];
    if (first === undefined) {
      continue;
    }
    if (was.type !== field.type) {
      entries.push({
        key: field.key,
        message: `"${labelOf(field)}" is the source for "${labelOf(first)}", so its type cannot change.`,
      });
    } else if (field.classification === "restricted" && was.classification !== "restricted") {
      entries.push({
        key: field.key,
        message: `"${labelOf(first)}" is shown only when "${labelOf(field)}" is answered, so "${labelOf(field)}" cannot be restricted.`,
      });
    }
    for (const option of was.options) {
      const named = dependants.find((dependant) =>
        dependant.visibleWhen?.values.includes(option.value),
      );
      if (named === undefined) {
        continue;
      }
      const now = field.options.find((item) => item.id === option.id);
      if (now === undefined) {
        entries.push({
          key: field.key,
          message: `The option "${option.label}" is named by the rule on "${labelOf(named)}". Remove that rule before deleting the option.`,
        });
      } else if (now.value !== option.value) {
        entries.push({
          key: field.key,
          message: `The option "${option.label}" is named by the rule on "${labelOf(named)}". Remove that rule before changing the option.`,
        });
      }
    }
  }
  return refusalsOf(entries);
}

/**
 * A rule whose source is no longer one the element may name: missing, later in form order, restricted,
 * or of a type that cannot be a source. The rule stays saved; saving and publishing are refused until
 * the editor picks a valid source or Always shown. The message names the element only, never the
 * source, which may be restricted.
 */
export function staleRules(fields: readonly BuilderField[]): Refusal[] {
  const entries: Refusal[] = [];
  for (const field of everyField(fields)) {
    const rule = field.visibleWhen;
    if (rule === undefined) {
      continue;
    }
    if (sourcesFor(fields, field.key).some((source) => source.key === rule.field)) {
      continue;
    }
    entries.push({
      key: field.key,
      message: `"${labelOf(field)}" depends on a question that can no longer be a source. Choose another question or Always shown.`,
    });
  }
  return refusalsOf(entries);
}
