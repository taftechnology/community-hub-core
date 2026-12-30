import { type Failure, failureText } from "./records-api";
import { useWritesOff } from "./writes-off";

/**
 * Whether a write is offered to this community now. The service refuses every Records write while
 * billing is read-only or the community is suspended; reading and exporting stay open.
 */
export function useRecordWrites(describe: typeof failureText = failureText) {
  const { readOnly, writesOff, refused } = useWritesOff();
  return {
    readOnly,
    writesOff,
    /** The words for a refused write; a 402 reads billing again, so the screen catches up. */
    explain(outcome: Failure, fallback: string, words?: Parameters<typeof failureText>[2]): string {
      refused(outcome);
      return describe(outcome, fallback, words);
    },
  };
}
