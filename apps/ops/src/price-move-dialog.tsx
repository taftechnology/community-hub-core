import { BillingDialog } from "./billing-write.js";
import { amountInWords, planAmountText, type GstBasis } from "./amount-words.js";
import {
  CANCEL_MOVE_DIALOG_DESCRIPTION,
  CANCEL_MOVE_DIALOG_TITLE,
  MOVE_DIALOG_TITLE,
  MOVE_REVIEW_TITLE,
  moveDialogDescription,
  moveReviewSentence,
  reviewWordsSentence,
} from "./messages.js";

export type PriceMoveDialogProps = {
  planKey: string;
  fromAmountMinor: number;
  toAmountMinor: number;
  basis: GstBasis | undefined;
  pending: boolean;
  onConfirm: (ticketReference: string) => void;
  onCancel: () => void;
};

// Move one client to the current price: the new amount is repeated in words before the passkey.
export function PriceMoveDialog({
  planKey,
  fromAmountMinor,
  toAmountMinor,
  basis,
  pending,
  onConfirm,
  onCancel,
}: PriceMoveDialogProps) {
  const from = planAmountText(planKey, fromAmountMinor, basis);
  const to = planAmountText(planKey, toAmountMinor, basis);
  return (
    <BillingDialog
      title={MOVE_DIALOG_TITLE}
      description={moveDialogDescription(from, to)}
      reviewTitle={MOVE_REVIEW_TITLE}
      pending={pending}
      review={() => (
        <div className="grid gap-2">
          <p className="m-0 text-sm font-semibold text-foreground">
            {moveReviewSentence(from, to)}
          </p>
          <p className="m-0 text-sm text-foreground">
            {reviewWordsSentence(amountInWords(toAmountMinor))}
          </p>
        </div>
      )}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}

export type CancelPriceMoveDialogProps = {
  pending: boolean;
  onConfirm: (ticketReference: string) => void;
  onCancel: () => void;
};

export function CancelPriceMoveDialog({
  pending,
  onConfirm,
  onCancel,
}: CancelPriceMoveDialogProps) {
  return (
    <BillingDialog
      title={CANCEL_MOVE_DIALOG_TITLE}
      description={CANCEL_MOVE_DIALOG_DESCRIPTION}
      pending={pending}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}
