import { failureText } from "./membership-api";
import { useRecordWrites } from "./records-writes";

/** As Records' writes, with the words of memberships. */
export function useMembershipWrites() {
  return useRecordWrites(failureText);
}
