// Pulls a date range of sales from Square and hands back one row per day,
// ready for the portal to save.
//
// The access token lives here and never reaches the browser, so this route is
// the only thing that talks to Square. It returns data and writes nothing —
// the portal saves with the signed-in owner's own Supabase session, which
// keeps RLS doing its job and means no service-role key has to exist.

import { createClient } from "@supabase/supabase-js";
import { aggregate, type SquareOrder, type SquarePayment, type SquareRefund } from "@/lib/square";

const SQUARE_BASE = process.env.SQUARE_API_BASE ?? "https://connect.squareup.com";
/** Pin a Square API version if you need one; otherwise the app's default. */
const SQUARE_VERSION = process.env.SQUARE_API_VERSION;

function bad(status: number, error: string) {
  return Response.json({ error }, { status });
}

async function square(path: string, init: RequestInit): Promise<unknown> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${process.env.SQUARE_ACCESS_TOKEN}`,
    "Content-Type": "application/json",
    ...(SQUARE_VERSION ? { "Square-Version": SQUARE_VERSION } : {}),
  };
  const res = await fetch(`${SQUARE_BASE}${path}`, { ...init, headers });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail =
      (body as { errors?: { detail?: string }[] }).errors?.[0]?.detail ??
      `Square returned ${res.status}`;
    throw new Error(detail);
  }
  return body;
}

/** The first active location, unless one is pinned by env. */
async function locationId(): Promise<string> {
  if (process.env.SQUARE_LOCATION_ID) return process.env.SQUARE_LOCATION_ID;
  const body = (await square("/v2/locations", { method: "GET" })) as {
    locations?: { id: string; status?: string }[];
  };
  const active = (body.locations ?? []).find((l) => l.status === "ACTIVE");
  if (!active) throw new Error("No active Square location on this account");
  return active.id;
}

/**
 * Square pages everything. Loop until the cursor runs out, with a ceiling so
 * a malformed range can't spin forever.
 */
async function pageAll<T>(
  fetchPage: (cursor?: string) => Promise<{ items: T[]; cursor?: string }>,
  cap = 50,
): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < cap; i++) {
    const { items, cursor: next } = await fetchPage(cursor);
    out.push(...items);
    if (!next) break;
    cursor = next;
  }
  return out;
}

export async function POST(request: Request) {
  if (!process.env.SQUARE_ACCESS_TOKEN) {
    return bad(500, "SQUARE_ACCESS_TOKEN isn't set on the server");
  }

  // Only the signed-in owner may pull sales figures.
  const token = (request.headers.get("authorization") ?? "").replace(
    /^Bearer /i,
    "",
  );
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!token || !url || !anonKey) return bad(401, "Not signed in");
  const { data: auth, error: authError } = await createClient(url, anonKey)
    .auth.getUser(token);
  if (authError || !auth?.user) return bad(401, "Not signed in");

  const { start, end } = (await request.json().catch(() => ({}))) as {
    start?: string;
    end?: string;
  };
  const isDate = (d: unknown) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d);
  if (!isDate(start) || !isDate(end)) {
    return bad(400, "start and end must be YYYY-MM-DD");
  }
  if (start! > end!) return bad(400, "start is after end");

  // Widen the UTC window a day each side of the local range: the evening of
  // the last local day carries the next UTC date, and aggregate() drops
  // whatever falls outside once it has bucketed by Chicago time.
  //
  // The offsets look backwards and are not. "+12:00" means the stamp is
  // twelve hours AHEAD of UTC, so midnight there is noon UTC the day before
  // — which is what widens the start. The mirrored "-12:00" on the end
  // reaches into the following UTC day, covering a 10 PM Chicago close that
  // lands at 04:00Z tomorrow. Getting these the wrong way round silently
  // narrows the window and drops the whole last day.
  const beginAt = `${start}T00:00:00+12:00`;
  const endAt = `${end}T23:59:59-12:00`;

  try {
    const loc = await locationId();

    const orders = await pageAll<SquareOrder>(async (cursor) => {
      const body = (await square("/v2/orders/search", {
        method: "POST",
        body: JSON.stringify({
          location_ids: [loc],
          limit: 500,
          cursor,
          query: {
            filter: {
              date_time_filter: { closed_at: { start_at: beginAt, end_at: endAt } },
              state_filter: { states: ["COMPLETED"] },
            },
            sort: { sort_field: "CLOSED_AT", sort_order: "ASC" },
          },
        }),
      })) as { orders?: SquareOrder[]; cursor?: string };
      return { items: body.orders ?? [], cursor: body.cursor };
    });

    const qs = (cursor?: string) =>
      new URLSearchParams({
        location_id: loc,
        begin_time: beginAt,
        end_time: endAt,
        limit: "100",
        ...(cursor ? { cursor } : {}),
      }).toString();

    const payments = await pageAll<SquarePayment>(async (cursor) => {
      const body = (await square(`/v2/payments?${qs(cursor)}`, {
        method: "GET",
      })) as { payments?: SquarePayment[]; cursor?: string };
      return { items: body.payments ?? [], cursor: body.cursor };
    });

    const refunds = await pageAll<SquareRefund>(async (cursor) => {
      const body = (await square(`/v2/refunds?${qs(cursor)}`, {
        method: "GET",
      })) as { refunds?: SquareRefund[]; cursor?: string };
      return { items: body.refunds ?? [], cursor: body.cursor };
    });

    const { days, unmapped } = aggregate(orders, payments, refunds);
    return Response.json({
      days: days.filter((d) => d.work_date >= start! && d.work_date <= end!),
      unmapped,
    });
  } catch (err) {
    return bad(502, err instanceof Error ? err.message : "Square request failed");
  }
}
