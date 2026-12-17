// Turning Square's orders, payments and refunds into the day rows the portal
// keeps. Pure functions only — the network lives in /api/square, so the part
// that is easy to get wrong is the part that can be tested.
//
// Two things here are load-bearing:
//
// Dates. Square stamps everything UTC, and the shop closes at 10 PM Chicago,
// so a 9:59 PM sale carries tomorrow's UTC date. Every bucket is the local
// Chicago day, or half of each evening would land on the following day.
//
// Money. Square counts in integer cents. Rounding each line to dollars as it
// goes would drift over a few hundred orders, so cents are summed whole and
// converted once at the end.

export const SHOP_TZ = "America/Chicago";

/** Sales tax rate to assume when splitting a refund we can't trace. */
const FALLBACK_TAX_RATE = 0.115;

export type SquareDay = {
  work_date: string;
  net_sales: number;
  tax: number;
  fees: number;
  mini_cups: number;
  regular_cups: number;
  super_cups: number;
  toppings: number;
  pints: number;
  tips: number;
  /** Orders counted into this day — shown so a thin day can be sanity-checked. */
  orders: number;
};

export type SquareAggregate = {
  days: SquareDay[];
  /**
   * Line items that matched no cup size. Surfaced rather than dropped: a new
   * menu item should show up as a question, not as quietly missing cups.
   */
  unmapped: string[];
};

type Bucket = "mini" | "regular" | "super" | "topping" | "pint";

/**
 * The live menu, by catalog variation id. Ids are exact and survive renames;
 * the name fallback below covers an item rebuilt in Square under a new id.
 */
const VARIATION_BUCKETS: Record<string, Bucket> = {
  GGF47NZUWMFDMRG7RS45G7AO: "mini", // Mini Nova, $6.90
  VXQWOA5GS3UCQBCF4MVAFPEM: "regular", // Regular, $8.90
  HXLGLX52DYTV6RM3AMU4DOYY: "super", // Super Nova, $10.90
  W2DXOKQAJPDQPIB5EFPYAEU4: "topping", // Extra Topping, $1.25
  FZKVQMP4OOATWI5DLGJHLN6C: "pint", // Pint, $15.00 — added 2026-12-14
};

function bucketFor(
  catalogObjectId: string | undefined,
  name: string | undefined,
): Bucket | null {
  if (catalogObjectId && VARIATION_BUCKETS[catalogObjectId]) {
    return VARIATION_BUCKETS[catalogObjectId];
  }
  const n = (name ?? "").trim().toLowerCase();
  if (n === "mini nova" || n === "mini") return "mini";
  if (n === "regular" || n === "regular nova") return "regular";
  if (n === "super nova" || n === "super") return "super";
  if (n === "extra topping") return "topping";
  if (n === "pint") return "pint";
  return null;
}

/**
 * The Chicago calendar day an instant falls on. en-CA formats as YYYY-MM-DD,
 * and Intl applies the zone's DST rules for that date rather than today's.
 */
export function localDay(iso: string, timeZone = SHOP_TZ): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(iso));
}

// Square's shapes, narrowed to the fields this file reads.
type Money = { amount?: number | null };
type SquareLineItem = {
  catalog_object_id?: string;
  name?: string;
  quantity?: string;
  gross_sales_money?: Money;
  total_discount_money?: Money;
};
export type SquareOrder = {
  id?: string;
  closed_at?: string;
  created_at?: string;
  state?: string;
  line_items?: SquareLineItem[];
  total_tax_money?: Money;
  total_tip_money?: Money;
};
export type SquarePayment = {
  order_id?: string;
  created_at?: string;
  processing_fee?: { amount_money?: Money }[];
};
export type SquareRefund = {
  order_id?: string;
  created_at?: string;
  status?: string;
  amount_money?: Money;
  processing_fee?: { amount_money?: Money }[];
};

type Cents = {
  net: number;
  tax: number;
  fees: number;
  tips: number;
  mini: number;
  regular: number;
  super: number;
  topping: number;
  pint: number;
  orders: number;
};

function emptyDay(): Cents {
  return {
    net: 0, tax: 0, fees: 0, tips: 0,
    mini: 0, regular: 0, super: 0, topping: 0, pint: 0, orders: 0,
  };
}

const cents = (m: Money | undefined | null): number => Number(m?.amount ?? 0);
const dollars = (c: number): number => Math.round(c) / 100;

/**
 * One row per Chicago day that saw activity. Refunds are netted out of the
 * day their original order fell on, not the day the refund was issued, so a
 * Monday sale refunded on Thursday doesn't dent Thursday's numbers.
 */
export function aggregate(
  orders: SquareOrder[],
  payments: SquarePayment[],
  refunds: SquareRefund[] = [],
  timeZone = SHOP_TZ,
): SquareAggregate {
  const byDay = new Map<string, Cents>();
  const unmapped = new Set<string>();
  /** order id -> the day it was counted into, for payments and refunds. */
  const orderDay = new Map<string, string>();
  /** order id -> tax as a share of its net, for splitting a refund. */
  const orderTaxRate = new Map<string, number>();

  const dayOf = (key: string): Cents => {
    const existing = byDay.get(key);
    if (existing) return existing;
    const fresh = emptyDay();
    byDay.set(key, fresh);
    return fresh;
  };

  for (const o of orders) {
    const stamp = o.closed_at ?? o.created_at;
    if (!stamp) continue;
    const key = localDay(stamp, timeZone);
    const d = dayOf(key);
    if (o.id) orderDay.set(o.id, key);

    let orderNet = 0;
    for (const li of o.line_items ?? []) {
      const qty = Math.round(Number(li.quantity ?? "0"));
      const net = cents(li.gross_sales_money) - cents(li.total_discount_money);
      orderNet += net;
      const bucket = bucketFor(li.catalog_object_id, li.name);
      if (bucket === null) {
        unmapped.add(li.name ?? li.catalog_object_id ?? "unnamed item");
        continue;
      }
      d[bucket] += qty;
    }
    const orderTax = cents(o.total_tax_money);
    d.net += orderNet;
    d.tax += orderTax;
    d.tips += cents(o.total_tip_money);
    d.orders++;
    if (o.id && orderNet > 0) orderTaxRate.set(o.id, orderTax / orderNet);
  }

  for (const p of payments) {
    const fee = (p.processing_fee ?? []).reduce(
      (a, f) => a + cents(f.amount_money),
      0,
    );
    if (fee === 0) continue;
    // Fall back to the payment's own day only when its order is outside the
    // window we pulled — otherwise fees would drift off their sales.
    const key =
      (p.order_id && orderDay.get(p.order_id)) ||
      (p.created_at ? localDay(p.created_at, timeZone) : null);
    if (!key) continue;
    dayOf(key).fees += fee;
  }

  for (const r of refunds) {
    if (r.status && r.status !== "COMPLETED") continue;
    const gross = cents(r.amount_money);
    if (gross === 0) continue;
    const key =
      (r.order_id && orderDay.get(r.order_id)) ||
      (r.created_at ? localDay(r.created_at, timeZone) : null);
    if (!key) continue;
    // The refund is tax-inclusive; split it at the original order's own rate
    // so the tax line stays consistent with what was actually collected.
    const rate =
      (r.order_id ? orderTaxRate.get(r.order_id) : undefined) ??
      FALLBACK_TAX_RATE;
    const preTax = Math.round(gross / (1 + rate));
    const d = dayOf(key);
    d.net -= preTax;
    d.tax -= gross - preTax;
    d.fees -= (r.processing_fee ?? []).reduce(
      (a, f) => a + cents(f.amount_money),
      0,
    );
  }

  const days: SquareDay[] = [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([work_date, c]) => ({
      work_date,
      net_sales: dollars(c.net),
      tax: dollars(c.tax),
      fees: dollars(c.fees),
      mini_cups: c.mini,
      regular_cups: c.regular,
      super_cups: c.super,
      toppings: c.topping,
      pints: c.pint,
      tips: dollars(c.tips),
      orders: c.orders,
    }));

  return { days, unmapped: [...unmapped].sort() };
}
