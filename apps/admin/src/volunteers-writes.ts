import { useRecordWrites } from "./records-writes";
import { failureText } from "./volunteers-api";

/** As Records' writes, with the words of volunteers. */
export function useVolunteerWrites() {
  return useRecordWrites(failureText);
}
