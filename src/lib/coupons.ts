/* ============================================================
   Coupons (Faheem Round 2, section D). One code helps two people:
   the buyer gets a discount at checkout, and the coupon's owner
   (a reseller / affiliate / customer who shared the code) earns
   loyalty points. Coupons auto-expire at expires_at, stop at
   max_uses, and can be disabled by staff at any time.
============================================================ */
export interface CouponRow {
  id: number; code: string; owner_account_id: number | null;
  discount_type: "percent" | "fixed"; discount_value: number | string;
  max_discount: number | string | null; min_total: number | string;
  owner_points: number; expires_at: string | Date | null;
  max_uses: number | null; used_count: number; status: string;
}

/* Why this coupon cannot be used on a cart of `total`, or null when it can. */
export function couponProblem(c: CouponRow, total: number, now = new Date()): string | null {
  if (c.status !== "active") return "This coupon is no longer active";
  if (c.expires_at && new Date(c.expires_at) <= now) return "This coupon has expired";
  if (c.max_uses != null && Number(c.used_count) >= Number(c.max_uses)) return "This coupon has reached its usage limit";
  if (total < Number(c.min_total)) return `This coupon needs an order of at least Rs ${Number(c.min_total).toLocaleString("en-PK")}`;
  return null;
}

/* Discount in rupees for a cart of `total` (before this coupon). */
export function couponDiscount(c: CouponRow, total: number): number {
  let d = c.discount_type === "percent"
    ? Math.floor((total * Number(c.discount_value)) / 100)
    : Number(c.discount_value);
  if (c.max_discount != null) d = Math.min(d, Number(c.max_discount));
  return Math.max(0, Math.min(d, total));
}
