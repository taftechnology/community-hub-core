import { RULE_OPERATORS, type RuleOperator } from "./forms-api";

// The words a show-when rule shows. This file and forms-api.ts are the only admin files that spell the
// operator values (import-boundary test, pin 19): the rule panel reads its labels from here.

/** The word after the source's name: "is" for a choice, "includes" for a checklist. */
export const OPERATOR_WORDS: Readonly<Record<RuleOperator, string>> = {
  [RULE_OPERATORS.choice]: "is",
  [RULE_OPERATORS.multi]: "includes",
};
