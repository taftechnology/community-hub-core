import { useRecordWrites } from "./records-writes";
import { shopFailureText } from "./shop-api";

/** As Records' writes, with the words of the shop. */
export function useShopWrites() {
  return useRecordWrites(shopFailureText);
}
