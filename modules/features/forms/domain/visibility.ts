import type { FormDefinition, FormField, VisibleWhen } from "./field-types.js";

/** A checkbox with options answers a list (the `includes` kind). */
function isMultiChoice(field: FormField): boolean {
  return field.type === "checkbox" && (field.options?.length ?? 0) > 0;
}

/** A consent, or a checkbox with no options, answers yes or no. */
function isYesNo(field: FormField): boolean {
  return (
    field.type === "consent" || (field.type === "checkbox" && (field.options?.length ?? 0) === 0)
  );
}

/**
 * Whether the source's answer satisfies the rule. A wrong type matches nothing. An unanswered
 * consent or option-less checkbox counts as "no"; any other unanswered source matches nothing.
 */
function sourceMatches(
  rule: VisibleWhen,
  source: FormField,
  answers: Readonly<Record<string, unknown>>,
): boolean {
  const raw = Object.hasOwn(answers, source.key) ? answers[source.key] : undefined;
  if (isMultiChoice(source)) {
    return (
      rule.operator === "includes" &&
      Array.isArray(raw) &&
      raw.some((item) => typeof item === "string" && rule.values.includes(item))
    );
  }
  if (rule.operator !== "equals") {
    return false;
  }
  if (isYesNo(source)) {
    if (raw === true) {
      return rule.values.includes("yes");
    }
    if (raw === false || raw === undefined || raw === null) {
      return rule.values.includes("no");
    }
    return false;
  }
  return (
    (source.type === "dropdown" || source.type === "radio") &&
    typeof raw === "string" &&
    rule.values.includes(raw)
  );
}

/**
 * The keys of the elements that are visible for these answers, in one pass in form order. Sections
 * are read open, depth-first. An element is visible when its section is visible, its own rule is
 * absent or true, and, when its rule's source is hidden, the rule is false (propagation). A source
 * that comes later in the order, or is not an element, matches nothing. Pure: it reads no clock and
 * no environment, and it makes no assumption about the types in `answers`.
 */
export function visibleKeys(
  definition: FormDefinition,
  answers: Readonly<Record<string, unknown>>,
): ReadonlySet<string> {
  const bag: Readonly<Record<string, unknown>> =
    typeof answers === "object" && answers !== null ? answers : {};
  const visible = new Set<string>();
  const elements = new Map<string, FormField>();

  const shown = (field: FormField, inherited: boolean): boolean => {
    if (!inherited) {
      return false;
    }
    if (field.visibleWhen === undefined) {
      return true;
    }
    const source = elements.get(field.visibleWhen.field);
    if (source === undefined || !visible.has(source.key)) {
      return false;
    }
    return sourceMatches(field.visibleWhen, source, bag);
  };

  for (const item of definition.fields) {
    const itemShown = shown(item, true);
    if (itemShown) {
      visible.add(item.key);
    }
    elements.set(item.key, item);
    if (item.type === "section") {
      for (const inner of item.fields ?? []) {
        if (shown(inner, itemShown)) {
          visible.add(inner.key);
        }
        elements.set(inner.key, inner);
      }
    }
  }
  return visible;
}
