// The only reader and writer of platform.giving_receipt_default (AGENTS.md section 6).
export {
  getGivingReceiptDefault,
  setGivingReceiptDefault,
  type GivingReceiptDefault,
  type SetGivingReceiptDefaultResult,
} from "../infrastructure/giving-receipt-default.js";
export { isReceiptWording, RECEIPT_WORDING_MAX } from "../domain/giving-input.js";
