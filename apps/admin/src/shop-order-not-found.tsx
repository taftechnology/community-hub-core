import { Link } from "react-router";

export function BackToOrders() {
  return (
    <Link className="self-start text-sm text-primary-ink underline" to="/shop/orders">
      Back to orders
    </Link>
  );
}

/** One message for an unknown, deleted or other parish's order. */
export function OrderNotFound() {
  return (
    <>
      <p>
        This order was not found. If you work in more than one community, check that you're in the
        right one.
      </p>
      <BackToOrders />
    </>
  );
}
