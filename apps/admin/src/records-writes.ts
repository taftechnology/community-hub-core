import { useBillingStatus } from "./billing-status";
import { useCommunity } from "./community";
import { usePeopleAccess } from "./people-access";
import { failureText, type Failure } from "./records-api";
import { useCommunitySuspendedHere } from "./suspended-communities";

/**
 * Whether the write buttons are off (a suspended or read-only community), and the words for a write
 * that was refused. A 402 reads billing again, which turns the buttons off.
 */
export function useRecordWrites(describe: typeof failureText = failureText) {
  const { slug } = useCommunity();
  const { access } = usePeopleAccess();
  const refused = useCommunitySuspendedHere(slug);
  const { status, refresh } = useBillingStatus();
  const readOnly = status?.state === "none" || status?.state === "read_only";
  return {
    readOnly,
    writesOff: readOnly || access.suspended === true || refused,
    explain(outcome: Failure, fallback: string, words?: Parameters<typeof failureText>[2]) {
      if (outcome.kind === "failed" && outcome.status === 402) {
        void refresh();
      }
      return describe(outcome, fallback, words);
    },
  };
}
