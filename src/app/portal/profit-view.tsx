"use client";

import { useMemo, useRef, useState } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  type DailySales,
  type LandlordRateChange,
  type MixSource,
  type Weather,
  type DayProfit,
  type Settings,
  type Shift,
  type TipDay,
  dayProfit,
  fmtDayShort,
  fmtMoney,
  landlordShareFor,
  parseDateStr,
  parseSquareReport,
  round2,
  shiftPay,
  toDateStr,
} from "@/lib/portal";
import { fetchDayWeather, fetchRangeWeather } from "@/lib/weather";
import type { SquareDay } from "@/lib/square";
import {
  type IncomeRange,
  projectIncome,
  simulateIncome,
} from "@/lib/insights";
import { Card, Modal, SectionLabel, btnSolidCls, inputCls } from "./ui";
import { ColumnChart } from "./charts";

// Chart hue — validated (dataviz six checks) against the cream surface.
const HUE = "#2d4f9e";

type Props = {
  supabase: SupabaseClient;
  shifts: Shift[];
  tips: TipDay[];
  sales: DailySales[];
  settings: Settings;
  salesReady: boolean;
  onChange: () => Promise<void>;
  notify: (msg: string) => void;
};

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const DAY_HEADERS = ["M", "T", "W", "T", "F", "S", "S"];

const COST_FIELDS = [
  ["mini_cost", "Mini (6oz) cost"],
  ["regular_cost", "Regular (8oz) cost"],
  ["super_cost", "Super (10oz) cost"],
  ["topping_cost", "Extra topping cost"],
  ["pint_cost", "Pint (16oz) cost"],
  ["landlord_pct", "Landlord share % (base)"],
  ["monthly_rent", "Monthly rent $"],
  ["mix_own_cost", "Our mix $/oz"],
  ["mix_copacker_cost", "Co-packer mix $/oz"],
  ["mini_oz", "Mini cup oz"],
  ["regular_oz", "Regular cup oz"],
  ["super_oz", "Super cup oz"],
  ["pint_oz", "Pint oz"],
] as const;

const MONEY_FIELDS = [
  ["net_sales", "Net sales $"],
  ["tax", "Tax $"],
  ["fees", "Fees $"],
  ["tips", "Tips $"],
] as const;

const MIX_OPTIONS: { value: MixSource; label: string; hint: string }[] = [
  { value: "own", label: "Our mix", hint: "made in-house" },
  { value: "copacker", label: "Co-packer", hint: "costs more per oz" },
];

const WEATHER_OPTIONS: { value: Weather; label: string; icon: string }[] = [
  { value: "sunny", label: "Sunny", icon: "☀" },
  { value: "cloudy", label: "Cloudy", icon: "☁" },
  { value: "rain", label: "Rain", icon: "☂" },
  { value: "snow", label: "Snow", icon: "❄" },
];

/** Same glyphs as the entry chips, so a cell reads like what you tapped. */
const WEATHER_ICON: Record<Weather, string> = {
  sunny: "\u2600",
  cloudy: "\u2601",
  rain: "\u2602",
  snow: "\u2744",
};

const COUNT_FIELDS = [
  ["mini_cups", "Mini"],
  ["regular_cups", "Regular"],
  ["super_cups", "Super"],
  ["toppings", "Xtra top."],
  ["pints", "Pints"],
] as const;

type FormState = {
  net_sales: string;
  tax: string;
  fees: string;
  /** Lives in the tips table, not daily_sales — edited here for convenience. */
  tips: string;
  mini_cups: string;
  regular_cups: string;
  super_cups: string;
  toppings: string;
  pints: string;
  mix_source: MixSource;
  weather: Weather | "";
  temp_f: string;
};

const emptyForm: FormState = {
  net_sales: "", tax: "", fees: "", tips: "",
  mini_cups: "", regular_cups: "", super_cups: "", toppings: "", pints: "",
  mix_source: "own", weather: "", temp_f: "",
};

function formFrom(
  sale: DailySales | undefined,
  tip: TipDay | undefined,
): FormState {
  const tips = tip ? String(Number(tip.amount)) : "";
  if (!sale) return { ...emptyForm, tips };
  return {
    net_sales: String(Number(sale.net_sales)),
    tax: String(Number(sale.tax)),
    fees: String(Number(sale.fees)),
    tips,
    mini_cups: String(sale.mini_cups),
    regular_cups: String(sale.regular_cups),
    super_cups: String(sale.super_cups),
    toppings: String(sale.toppings),
    pints: String(sale.pints ?? 0),
    mix_source: sale.mix_source ?? "own",
    weather: sale.weather ?? "",
    temp_f: sale.temp_f === null || sale.temp_f === undefined ? "" : String(sale.temp_f),
  };
}

/** Compact money for tight spaces: 2286 -> "$2.3k". */
function fmtMoneyShort(v: number): string {
  const sign = v < 0 ? "−" : "";
  const a = Math.abs(v);
  if (a >= 1000) return `${sign}$${(a / 1000).toFixed(1)}k`;
  return `${sign}$${Math.round(a)}`;
}

/** The simulated 10th–90th percentile band under a projection figure. */
function RangeLine({ r }: { r: IncomeRange }) {
  if (r.high <= 0 && r.low <= 0) return null;
  return (
    <p className="mt-0.5 text-[9px] leading-tight text-muted/70">
      {fmtMoneyShort(r.low)} – {fmtMoneyShort(r.high)}
    </p>
  );
}

/** Compact money for calendar cells: 2286 -> "2.3k", -120 -> "-120". */
function fmtCompact(v: number): string {
  const sign = v < 0 ? "-" : "";
  const a = Math.abs(v);
  return a >= 1000 ? `${sign}${(a / 1000).toFixed(1)}k` : `${sign}${Math.round(a)}`;
}

export function ProfitView({
  supabase,
  shifts,
  tips,
  sales,
  settings,
  salesReady,
  onChange,
  notify,
}: Props) {
  const today = new Date();
  const todayStr = toDateStr(today);
  const [year, setYear] = useState(today.getFullYear());
  const [month, setMonth] = useState(today.getMonth());
  const [selDate, setSelDate] = useState<string | null>(null);
  const [wxBusy, setWxBusy] = useState(false);
  const [wxAuto, setWxAuto] = useState(false);
  const wxAbort = useRef<AbortController | null>(null);
  const [fillBusy, setFillBusy] = useState(false);
  const [sqBusy, setSqBusy] = useState(false);
  const [sqMonthBusy, setSqMonthBusy] = useState(false);
  const [form, setForm] = useState<FormState>({ ...emptyForm });
  const [paste, setPaste] = useState("");
  const [busy, setBusy] = useState(false);

  function moveMonth(delta: number) {
    const next = new Date(year, month + delta, 1);
    setYear(next.getFullYear());
    setMonth(next.getMonth());
  }

  const prefix = `${year}-${String(month + 1).padStart(2, "0")}`;

  const laborByDate = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of shifts) {
      map.set(s.work_date, round2((map.get(s.work_date) ?? 0) + shiftPay(s)));
    }
    return map;
  }, [shifts]);

  const salesByDate = useMemo(
    () => new Map(sales.map((s) => [s.work_date, s])),
    [sales],
  );

  const tipsByDate = useMemo(
    () => new Map(tips.map((t) => [t.work_date, t])),
    [tips],
  );

  const profitByDate = useMemo(() => {
    const map = new Map<string, DayProfit>();
    for (const s of sales) {
      map.set(
        s.work_date,
        dayProfit(s, settings, laborByDate.get(s.work_date) ?? 0),
      );
    }
    return map;
  }, [sales, settings, laborByDate]);

  const monthRows = useMemo(
    () =>
      sales
        .filter((s) => s.work_date.startsWith(prefix))
        .map((s) => ({ sales: s, p: profitByDate.get(s.work_date)! })),
    [sales, prefix, profitByDate],
  );

  const monthTips = useMemo(
    () =>
      round2(
        tips
          .filter((t) => t.work_date.startsWith(prefix))
          .reduce((a, t) => a + Number(t.amount), 0),
      ),
    [tips, prefix],
  );

  const totals = useMemo(() => {
    const sum = (f: (r: { sales: DailySales; p: DayProfit }) => number) =>
      round2(monthRows.reduce((a, r) => a + f(r), 0));
    return {
      net: sum((r) => Number(r.sales.net_sales)),
      tax: sum((r) => Number(r.sales.tax)),
      profit: sum((r) => r.p.profit),
      cogs: sum((r) => r.p.cogs),
      labor: sum((r) => r.p.labor),
      fees: sum((r) => Number(r.sales.fees)),
      landlord: sum((r) => r.p.landlordShare),
      mixUplift: sum((r) => r.p.mixUplift),
      cups: monthRows.reduce(
        (a, r) =>
          a +
          r.sales.mini_cups +
          r.sales.regular_cups +
          r.sales.super_cups +
          (r.sales.pints ?? 0),
        0,
      ),
      mini: monthRows.reduce((a, r) => a + r.sales.mini_cups, 0),
      regular: monthRows.reduce((a, r) => a + r.sales.regular_cups, 0),
      super: monthRows.reduce((a, r) => a + r.sales.super_cups, 0),
      toppings: monthRows.reduce((a, r) => a + r.sales.toppings, 0),
      pints: monthRows.reduce((a, r) => a + (r.sales.pints ?? 0), 0),
    };
  }, [monthRows]);

  // Supabase returns every column it has, with nulls — so a row that lacks the
  // key entirely means the column itself is absent and the migration is unrun.
  // Without this the whole feature degrades silently: nothing saves, nothing
  // draws, and no part of the UI says why.
  const missingColumns = useMemo(() => {
    const row = sales[0];
    if (!row) return [] as string[];
    return (["mix_source", "weather", "temp_f"] as const).filter(
      (c) => !(c in row),
    );
  }, [sales]);

  // Pints ship in their own migration, so they get their own guard: without
  // the column every pint saved would vanish without a word.
  const pintsMissing = useMemo(() => {
    const row = sales[0];
    return row ? !("pints" in row) : false;
  }, [sales]);

  // A month can straddle a rate change, so the note names every rate it used
  // rather than asserting the current one applied all month.
  const landlordRateLabel = useMemo(() => {
    const rates = [...new Set(monthRows.map((r) => r.p.landlordPct))].sort(
      (a, b) => a - b,
    );
    const lessFees = monthRows.filter((r) => r.p.landlordLessFees).length;
    const suffix =
      lessFees === 0
        ? ""
        : lessFees === monthRows.length
          ? ", less card fees"
          : ", partly less card fees";
    if (rates.length === 0) return `${Number(settings.landlord_pct)}%`;
    if (rates.length === 1) return `${rates[0]}%${suffix}`;
    return `${rates[0]}–${rates[rates.length - 1]}%${suffix}`;
  }, [monthRows, settings.landlord_pct]);

  // What's actually left after the landlord's cut and the month's rent.
  const bottomLine = round2(
    totals.profit - totals.landlord - Number(settings.monthly_rent),
  );

  // Sorted by date for the profit-by-day chart.
  const chartRows = useMemo(
    () =>
      [...monthRows].sort((a, b) =>
        a.sales.work_date.localeCompare(b.sales.work_date),
      ),
    [monthRows],
  );

  // Where each $100 of sales goes (cups / wages / fees / profit).
  const per100 = useMemo(() => {
    if (totals.net <= 0) return null;
    const share = (v: number) => round2((v / totals.net) * 100);
    return {
      cogs: share(totals.cogs),
      labor: share(totals.labor),
      fees: share(totals.fees),
      profit: share(totals.profit),
      landlord: share(totals.landlord),
    };
  }, [totals]);

  // Projections from ALL entered days (not just the viewed month).
  // Shared by both projections: profit alone excludes the landlord's cut and
  // rent, so both are handed in and each future day is priced at the rate
  // that will apply on it.
  const incomeEntries = useMemo(
    () =>
      sales.map((s) => {
        const p = dayProfit(s, settings, laborByDate.get(s.work_date) ?? 0);
        return {
          work_date: s.work_date,
          net: Number(s.net_sales),
          profit: p.profit,
          fees: Number(s.fees),
          landlord: p.landlordShare,
        };
      }),
    [sales, settings, laborByDate],
  );

  const overhead = useMemo(
    () => ({
      landlordShare: (dateStr: string, net: number, fees: number) =>
        landlordShareFor(dateStr, net, fees, settings),
      monthlyRent: Number(settings.monthly_rent),
    }),
    [settings],
  );

  const projection = useMemo(
    () => projectIncome(incomeEntries, today, overhead),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [incomeEntries, overhead],
  );

  // Same inputs, simulated instead of averaged — shows the spread around it.
  const simulation = useMemo(
    () => simulateIncome(incomeEntries, today, overhead),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [incomeEntries, overhead],
  );

  const cells = useMemo(() => {
    const first = new Date(year, month, 1);
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const blanks = (first.getDay() + 6) % 7;
    const out: (string | null)[] = Array(blanks).fill(null);
    for (let d = 1; d <= daysInMonth; d++) {
      out.push(toDateStr(new Date(year, month, d)));
    }
    return out;
  }, [year, month]);

  /**
   * Fill the weather fields from Open-Meteo. Skipped when the day already has
   * weather logged unless `force` (the refresh button) says otherwise, and
   * silent on failure — a missed lookup just leaves the chips to be tapped.
   */
  function lookupWeather(dateStr: string, force: boolean, sale?: DailySales) {
    const logged =
      !!sale?.weather || (sale?.temp_f !== null && sale?.temp_f !== undefined);
    if (logged && !force) return;
    wxAbort.current?.abort();
    const ac = new AbortController();
    wxAbort.current = ac;
    setWxBusy(true);
    void fetchDayWeather(dateStr, ac.signal)
      .then((hit) => {
        if (!hit || ac.signal.aborted) return;
        setForm((prev) =>
          // Never clobber something typed while the request was in flight.
          force || (prev.weather === "" && prev.temp_f === "")
            ? { ...prev, weather: hit.weather, temp_f: String(hit.temp_f) }
            : prev,
        );
        setWxAuto(true);
      })
      .catch(() => {})
      .finally(() => {
        if (!ac.signal.aborted) setWxBusy(false);
      });
  }

  /** Spoken name for a calendar cell — the glyphs inside it are decorative. */
  function cellLabel(dateStr: string): string {
    const day = Number(dateStr.slice(8));
    const sale = salesByDate.get(dateStr);
    const p = profitByDate.get(dateStr);
    const bits: string[] = [`Day ${day}`];
    if (p) bits.push(`profit ${fmtMoney(p.profit)}`);
    if (sale?.weather) bits.push(sale.weather);
    if (sale?.temp_f !== null && sale?.temp_f !== undefined) {
      bits.push(`${sale.temp_f} degrees`);
    }
    if (sale?.mix_source === "copacker") bits.push("co-packer mix");
    return bits.join(", ");
  }

  function openDay(dateStr: string) {
    const sale = salesByDate.get(dateStr);
    setSelDate(dateStr);
    setForm(formFrom(sale, tipsByDate.get(dateStr)));
    setPaste("");
    setWxAuto(false);
    setWxBusy(false);
    lookupWeather(dateStr, false, sale);
  }

  /**
   * Days this month that have sales logged but no weather — everything
   * recorded before the lookup existed.
   */
  const missingWeather = useMemo(
    () =>
      monthRows
        .filter(
          (r) =>
            !r.sales.weather &&
            (r.sales.temp_f === null || r.sales.temp_f === undefined),
        )
        .map((r) => r.sales)
        .sort((a, b) => a.work_date.localeCompare(b.work_date)),
    [monthRows],
  );

  /** Backfill every weather-less day this month in one request. */
  /**
   * Pull the viewed month from Square and save every day that has no sales
   * row yet. Days already logged are left alone: a figure corrected by hand
   * shouldn't be quietly replaced by a fresh read.
   */
  /**
   * Backfill the visible month from Square, touching only days that have no
   * sales row yet. Days already logged are left exactly as they are — this
   * is for catching up, not for correcting. To revise a day that exists,
   * open it and use the day's own Pull from Square.
   */
  async function pullMonthFromSquare() {
    setSqMonthBusy(true);
    const lastOfMonth = new Date(year, month + 1, 0).getDate();
    const start = `${prefix}-01`;
    const monthEnd = `${prefix}-${String(lastOfMonth).padStart(2, "0")}`;
    // Never ask for days that haven't happened yet.
    const end = monthEnd < todayStr ? monthEnd : todayStr;
    try {
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      if (!token) throw new Error("Session expired — sign in again");
      const res = await fetch("/api/square", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ start, end }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        days?: SquareDay[];
        unmapped?: string[];
        error?: string;
      };
      if (!res.ok) throw new Error(body.error ?? "Square request failed");
      const days = body.days ?? [];
      const fresh = days.filter((d) => !salesByDate.has(d.work_date));
      if (fresh.length === 0) {
        notify(
          days.length === 0
            ? "Square has no sales for this month yet"
            : "Every day Square knows about is already logged",
        );
        return;
      }
      const stamp = new Date().toISOString();
      const { error } = await supabase.from("daily_sales").upsert(
        fresh.map((d) => ({
          work_date: d.work_date,
          net_sales: d.net_sales,
          tax: d.tax,
          fees: d.fees,
          mini_cups: d.mini_cups,
          regular_cups: d.regular_cups,
          super_cups: d.super_cups,
          toppings: d.toppings,
          pints: d.pints,
          updated_at: stamp,
        })),
      );
      if (error) throw new Error(error.message);
      // Tips only for days that had none — the Week tab owns that figure.
      const tipRows = fresh
        .filter((d) => d.tips > 0 && !tipsByDate.has(d.work_date))
        .map((d) => ({ work_date: d.work_date, amount: d.tips, updated_at: stamp }));
      if (tipRows.length > 0) await supabase.from("tips").upsert(tipRows);
      await onChange();
      const already = days.length - fresh.length;
      notify(
        `Added ${fresh.length} day${fresh.length === 1 ? "" : "s"} from Square` +
          (already > 0 ? ` · ${already} already logged, left alone` : "") +
          (body.unmapped?.length
            ? ` · not counted as cups: ${body.unmapped.join(", ")}`
            : ""),
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : "Couldn't reach Square");
    } finally {
      setSqMonthBusy(false);
    }
  }

  /**
   * Fill the open day from Square. This fills the form and saves nothing:
   * a day already entered by hand stays as it is until the numbers are
   * looked at and Save is pressed. Deliberately one day at a time — a
   * month-wide write was too blunt a tool next to hand-kept rows.
   */
  async function pullDayFromSquare() {
    if (!selDate) return;
    setSqBusy(true);
    try {
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      if (!token) throw new Error("Session expired — sign in again");
      const res = await fetch("/api/square", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ start: selDate, end: selDate }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        days?: SquareDay[];
        unmapped?: string[];
        error?: string;
      };
      if (!res.ok) throw new Error(body.error ?? "Square request failed");
      const d = (body.days ?? []).find((x) => x.work_date === selDate);
      if (!d) {
        notify("Square has no sales for that day");
        return;
      }
      setForm((prev) => ({
        ...prev,
        net_sales: String(d.net_sales),
        tax: String(d.tax),
        fees: String(d.fees),
        // A zero from Square shouldn't wipe a tip total the Week tab owns.
        tips: d.tips > 0 ? String(d.tips) : prev.tips,
        mini_cups: String(d.mini_cups),
        regular_cups: String(d.regular_cups),
        super_cups: String(d.super_cups),
        toppings: String(d.toppings),
        pints: String(d.pints),
        // Square knows none of these — leave what's already chosen.
        mix_source: prev.mix_source,
        weather: prev.weather,
        temp_f: prev.temp_f,
      }));
      notify(
        `Filled ${d.orders} order${d.orders === 1 ? "" : "s"} from Square — review, then save` +
          (body.unmapped?.length
            ? ` · not counted as cups: ${body.unmapped.join(", ")}`
            : ""),
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : "Couldn't reach Square");
    } finally {
      setSqBusy(false);
    }
  }

  async function fillMonthWeather() {
    if (missingWeather.length === 0) return;
    setFillBusy(true);
    const first = missingWeather[0].work_date;
    const last = missingWeather[missingWeather.length - 1].work_date;
    const found = await fetchRangeWeather(first, last).catch(
      () => new Map<string, { weather: Weather; temp_f: number }>(),
    );
    const rows = missingWeather
      .filter((sale) => found.has(sale.work_date))
      .map((sale) => ({
        ...sale,
        weather: found.get(sale.work_date)!.weather,
        temp_f: found.get(sale.work_date)!.temp_f,
        updated_at: new Date().toISOString(),
      }));
    if (rows.length === 0) {
      notify("No weather available for those days");
      setFillBusy(false);
      return;
    }
    const { error } = await supabase.from("daily_sales").upsert(rows);
    if (error) {
      notify(`Couldn't fill: ${error.message}`);
    } else {
      await onChange();
      const missed = missingWeather.length - rows.length;
      notify(
        `Weather filled for ${rows.length} day${rows.length === 1 ? "" : "s"}` +
          (missed > 0 ? ` · ${missed} unavailable` : ""),
      );
    }
    setFillBusy(false);
  }

  function closeDay() {
    wxAbort.current?.abort();
    setWxBusy(false);
    setSelDate(null);
  }

  function handlePaste(text: string) {
    setPaste(text);
    const p = parseSquareReport(text);
    const found =
      p.net_sales !== null || p.mini_cups !== null || p.regular_cups !== null;
    if (!found) return;
    setForm((prev) => ({
      net_sales: p.net_sales !== null ? String(p.net_sales) : prev.net_sales,
      tax: p.tax !== null ? String(p.tax) : prev.tax,
      fees: p.fees !== null ? String(p.fees) : prev.fees,
      tips: p.tips !== null ? String(p.tips) : prev.tips,
      mini_cups: p.mini_cups !== null ? String(p.mini_cups) : prev.mini_cups,
      regular_cups:
        p.regular_cups !== null ? String(p.regular_cups) : prev.regular_cups,
      super_cups:
        p.super_cups !== null ? String(p.super_cups) : prev.super_cups,
      toppings: p.toppings !== null ? String(p.toppings) : prev.toppings,
      pints: p.pints !== null ? String(p.pints) : prev.pints,
      // Not in the Square email — whatever was already selected stands.
      mix_source: prev.mix_source,
      weather: prev.weather,
      temp_f: prev.temp_f,
    }));
    if (p.date && p.date !== selDate) {
      setSelDate(p.date);
      const d = parseDateStr(p.date);
      setYear(d.getFullYear());
      setMonth(d.getMonth());
      notify(`Filled from the ${p.date} report`);
    }
  }

  async function saveSales() {
    if (!selDate) return;
    const money = (v: string) => Math.round(Number(v || "0") * 100) / 100;
    const count = (v: string) => Math.round(Number(v || "0"));
    const vals = {
      net_sales: money(form.net_sales),
      tax: money(form.tax),
      fees: money(form.fees),
      mini_cups: count(form.mini_cups),
      regular_cups: count(form.regular_cups),
      super_cups: count(form.super_cups),
      toppings: count(form.toppings),
      pints: count(form.pints),
    };
    const tipVal = money(form.tips);
    if (
      Object.values(vals).some((v) => !Number.isFinite(v) || v < 0) ||
      !Number.isFinite(tipVal) ||
      tipVal < 0
    ) {
      notify("Numbers can't be negative");
      return;
    }
    setBusy(true);

    // Tips live in their own table (shared with the Week tab), so they save
    // independently of the sales row.
    const tipsChanged =
      tipVal !== Number(tipsByDate.get(selDate)?.amount ?? 0);
    let tipError = null;
    if (tipsChanged) {
      const res =
        tipVal > 0
          ? await supabase.from("tips").upsert({
              work_date: selDate,
              amount: tipVal,
              updated_at: new Date().toISOString(),
            })
          : await supabase.from("tips").delete().eq("work_date", selDate);
      tipError = res.error;
    }

    const allZero = Object.values(vals).every((v) => v === 0);
    const temp = form.temp_f.trim() === "" ? null : Math.round(Number(form.temp_f));
    if (temp !== null && !Number.isFinite(temp)) {
      notify("Temperature has to be a number");
      setBusy(false);
      return;
    }
    const extras = {
      mix_source: form.mix_source,
      weather: form.weather === "" ? null : form.weather,
      temp_f: temp,
    };
    let salesRes = allZero
      ? await supabase.from("daily_sales").delete().eq("work_date", selDate)
      : await supabase.from("daily_sales").upsert({
          work_date: selDate,
          ...vals,
          ...extras,
          updated_at: new Date().toISOString(),
        });
    // Mix source and weather only exist after migration-mix-weather.sql; save
    // the rest rather than losing the day's numbers over a missing column.
    if (!allZero && salesRes.error?.code === "PGRST204") {
      salesRes = await supabase.from("daily_sales").upsert({
        work_date: selDate,
        ...vals,
        updated_at: new Date().toISOString(),
      });
      if (!salesRes.error) notify("Saved — run migration-mix-weather.sql for mix/weather");
    }

    const err = salesRes.error ?? tipError;
    if (err) {
      notify(`Couldn't save: ${err.message}`);
    } else {
      await onChange();
      notify(
        allZero && tipVal === 0
          ? "Day cleared"
          : tipsChanged
            ? "Sales + tips saved"
            : "Sales saved",
      );
      closeDay();
    }
    setBusy(false);
  }

  const previewProfit = useMemo(() => {
    if (!selDate) return null;
    const money = (v: string) => Number(v || "0");
    const count = (v: string) => Number(v || "0");
    const temp: DailySales = {
      work_date: selDate,
      net_sales: money(form.net_sales),
      tax: money(form.tax),
      fees: money(form.fees),
      mini_cups: count(form.mini_cups),
      regular_cups: count(form.regular_cups),
      super_cups: count(form.super_cups),
      toppings: count(form.toppings),
      pints: count(form.pints),
      mix_source: form.mix_source,
      updated_at: "",
    };
    if (
      Object.values(temp).some(
        (v) => typeof v === "number" && !Number.isFinite(v),
      )
    ) {
      return null;
    }
    return dayProfit(temp, settings, laborByDate.get(selDate) ?? 0);
  }, [selDate, form, settings, laborByDate]);

  async function saveRateChanges(next: LandlordRateChange[]) {
    const sorted = [...next].sort((a, b) => a.from.localeCompare(b.from));
    const { error } = await supabase
      .from("settings")
      .update({
        landlord_rate_changes: sorted,
        updated_at: new Date().toISOString(),
      })
      .eq("id", 1);
    if (error) {
      notify(`Couldn't save: ${error.message}`);
      return;
    }
    await onChange();
    notify("Landlord rates updated");
  }

  function addRateChange(form: HTMLFormElement) {
    const data = new FormData(form);
    const from = String(data.get("from") ?? "");
    const pct = Number(data.get("pct"));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) {
      notify("Pick a start date");
      return;
    }
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
      notify("Percentage has to be between 0 and 100");
      return;
    }
    const lessFees = data.get("less_fees") === "on";
    const existing = (settings.landlord_rate_changes ?? []).filter(
      (c) => c.from !== from,
    );
    void saveRateChanges([
      ...existing,
      lessFees ? { from, pct, less_fees: true } : { from, pct },
    ]);
    form.reset();
  }

  async function saveSetting(
    key: (typeof COST_FIELDS)[number][0],
    input: HTMLInputElement,
  ) {
    const v = Number(input.value);
    const current = Number(settings[key]);
    if (!Number.isFinite(v) || v < 0) {
      notify("Enter a valid number");
      input.value = String(current);
      return;
    }
    if (v === current) return;
    const { error } = await supabase
      .from("settings")
      .update({ [key]: v, updated_at: new Date().toISOString() })
      .eq("id", 1);
    if (error) {
      notify(`Couldn't save: ${error.message}`);
      input.value = String(current);
    } else {
      await onChange();
      notify("Costs updated");
    }
  }

  if (!salesReady) {
    return (
      <Card className="py-10 text-center">
        <p className="mx-auto max-w-sm text-sm leading-relaxed text-muted">
          Run{" "}
          <span className="font-semibold text-charcoal">
            supabase/migration-daily-sales.sql
          </span>{" "}
          in the Supabase SQL Editor to turn on sales &amp; profit tracking.
        </p>
      </Card>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      {missingColumns.length > 0 && (
        <Card className="border-[#a04a4a]/40">
          <p className="text-xs leading-relaxed text-charcoal">
            <span className="font-semibold">Mix and weather aren&apos;t saving.</span>{" "}
            This database is missing {missingColumns.join(", ")} — run{" "}
            <code className="bg-charcoal/5 px-1">
              supabase/migration-mix-weather.sql
            </code>{" "}
            in the Supabase SQL Editor. Until then the calendar can&apos;t show
            weather and co-packer days are priced as our own mix.
          </p>
        </Card>
      )}

      {pintsMissing && (
        <Card className="border-[#a04a4a]/40">
          <p className="text-xs leading-relaxed text-charcoal">
            <span className="font-semibold">Pints aren&apos;t saving.</span>{" "}
            This database has no <code className="bg-charcoal/5 px-1">pints</code>{" "}
            column — run{" "}
            <code className="bg-charcoal/5 px-1">
              supabase/migration-pints.sql
            </code>{" "}
            in the Supabase SQL Editor. Until then pints are counted as zero and
            their cost is left out of profit.
          </p>
        </Card>
      )}

      {/* Month navigation */}
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          aria-label="Previous month"
          onClick={() => moveMonth(-1)}
          className="flex h-9 w-9 items-center justify-center border border-charcoal/25 transition hover:bg-charcoal hover:text-cream"
        >
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className="h-3.5 w-3.5" aria-hidden="true">
            <path d="M10 3L5 8l5 5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <p className="font-display text-base tracking-[0.08em] sm:text-lg">
          {MONTH_NAMES[month]} {year}
        </p>
        <button
          type="button"
          aria-label="Next month"
          onClick={() => moveMonth(1)}
          className="flex h-9 w-9 items-center justify-center border border-charcoal/25 transition hover:bg-charcoal hover:text-cream"
        >
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className="h-3.5 w-3.5" aria-hidden="true">
            <path d="M6 3l5 5-5 5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </div>

      {/* Month tiles + a slim strip for the money-to-account-for trio */}
      <div className="grid grid-cols-2 gap-2">
        <Card className="text-center">
          <SectionLabel>Net sales</SectionLabel>
          <p className="mt-1 font-display text-xl">{fmtMoney(totals.net)}</p>
        </Card>
        <Card className="text-center">
          <SectionLabel>Profit</SectionLabel>
          <p
            className={`mt-1 font-display text-xl ${totals.profit < 0 ? "text-[#a04a4a]" : ""}`}
          >
            {fmtMoney(totals.profit)}
          </p>
        </Card>
      </div>
      <Card className="!py-2.5">
        <div className="grid grid-cols-3 gap-2 text-center">
          <div>
            <p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted">
              Tax to set aside
            </p>
            <p className="mt-0.5 font-display text-base text-[#2d4f9e]">
              {fmtMoney(totals.tax)}
            </p>
          </div>
          <div>
            <p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted">
              Card fees
            </p>
            <p className="mt-0.5 font-display text-base text-[#a04a4a]">
              {fmtMoney(totals.fees)}
            </p>
          </div>
          <div>
            <p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted">
              Tips
            </p>
            <p className="mt-0.5 font-display text-base text-[#5a7d4f]">
              {fmtMoney(monthTips)}
            </p>
          </div>
        </div>
      </Card>

      {monthRows.length > 0 && (
        <p className="text-center text-[10px] leading-relaxed text-muted/80">
          Profit = net sales − cups cost ({fmtMoney(totals.cogs)}) − wages (
          {fmtMoney(totals.labor)}) − card fees ({fmtMoney(totals.fees)}).
          <br />
          Landlord share ({landlordRateLabel}):{" "}
          {fmtMoney(totals.landlord)} — after it:{" "}
          {fmtMoney(round2(totals.profit - totals.landlord))}
          <br />
          Less rent ({fmtMoney(Number(settings.monthly_rent))}) ={" "}
          <span
            className={`font-semibold ${
              bottomLine < 0 ? "text-[#a04a4a]" : "text-charcoal"
            }`}
          >
            {fmtMoney(bottomLine)}
          </span>{" "}
          take-home
        </p>
      )}

      {/* Profit calendar */}
      <p className="text-center text-[10px] text-muted">
        Tap a day to paste the Square email or enter sales.
      </p>
      <div className="grid grid-cols-7 gap-px border border-charcoal/15 bg-charcoal/15 sm:-ml-[5%] sm:w-[110%]">
        {DAY_HEADERS.map((h, i) => (
          <div
            key={`${h}-${i}`}
            className="bg-cream py-1.5 text-center text-[9px] font-semibold uppercase tracking-[0.2em] text-muted"
          >
            {h}
          </div>
        ))}
        {cells.map((dateStr, i) =>
          dateStr === null ? (
            <div key={`blank-${i}`} className="min-h-16 bg-cream/60 sm:min-h-[4.5rem]" />
          ) : (
            <button
              key={dateStr}
              type="button"
              onClick={() => openDay(dateStr)}
              aria-label={cellLabel(dateStr)}
              className={`flex min-h-16 flex-col items-center justify-between bg-cream-soft p-1 transition hover:bg-cream-deep sm:min-h-[4.5rem] ${
                dateStr === todayStr
                  ? "outline outline-1 -outline-offset-1 outline-charcoal"
                  : ""
              }`}
            >
              <span className="flex w-full items-start justify-between px-0.5">
                <span
                  className={`text-[11px] ${
                    dateStr === todayStr
                      ? "font-bold text-charcoal"
                      : "text-charcoal-soft"
                  }`}
                >
                  {Number(dateStr.slice(8))}
                </span>
                {salesByDate.get(dateStr)?.mix_source === "copacker" && (
                  <span
                    className="mt-1 h-1.5 w-1.5 rounded-full bg-[#8a5a2b]"
                    title="Co-packer mix"
                    aria-hidden="true"
                  />
                )}
              </span>
              {/* Weather sits between the date and the profit, so the two
                  numbers don't read as one block. */}
              {(() => {
                const sale = salesByDate.get(dateStr);
                const icon = sale?.weather ? WEATHER_ICON[sale.weather] : null;
                const temp =
                  sale?.temp_f === null || sale?.temp_f === undefined
                    ? null
                    : `${sale.temp_f}°`;
                if (!icon && !temp) return null;
                return (
                  <span
                    className="flex items-center gap-0.5 leading-none text-muted"
                    aria-hidden="true"
                  >
                    {icon && <span className="text-[10.5px]">{icon}</span>}
                    {temp && <span className="text-[9px]">{temp}</span>}
                  </span>
                );
              })()}
              {profitByDate.has(dateStr) && (
                <span
                  className={`pb-0.5 text-[10px] font-semibold leading-none ${
                    profitByDate.get(dateStr)!.profit < 0
                      ? "text-[#a04a4a]"
                      : "text-[#5a7d4f]"
                  }`}
                >
                  {fmtCompact(profitByDate.get(dateStr)!.profit)}
                </span>
              )}
            </button>
          ),
        )}
      </div>

      {missingColumns.length === 0 && salesReady && (
        <p className="-mt-1 text-center text-[10px] text-muted/80">
          <button
            type="button"
            disabled={sqMonthBusy}
            onClick={pullMonthFromSquare}
            className="font-semibold text-charcoal underline underline-offset-2 transition hover:text-muted disabled:opacity-50"
          >
            {sqMonthBusy ? "Pulling…" : "Pull the month from Square"}
          </button>{" "}
          · adds only days with nothing logged yet
        </p>
      )}

      {missingColumns.length === 0 && missingWeather.length > 0 && (
        <p className="-mt-1 text-center text-[10px] text-muted/80">
          {missingWeather.length} day{missingWeather.length === 1 ? "" : "s"} this
          month {missingWeather.length === 1 ? "has" : "have"} no weather.{" "}
          <button
            type="button"
            disabled={fillBusy}
            onClick={fillMonthWeather}
            className="font-semibold text-charcoal underline underline-offset-2 transition hover:text-muted disabled:opacity-50"
          >
            {fillBusy ? "Filling…" : "Fill them"}
          </button>
        </p>
      )}

      {monthRows.some((r) => r.sales.mix_source === "copacker") && (
        <p className="-mt-1 text-center text-[10px] text-muted/80">
          <span
            className="mr-1 inline-block h-1.5 w-1.5 rounded-full bg-[#8a5a2b] align-middle"
            aria-hidden="true"
          />
          Co-packer mix ran{" "}
          {monthRows.filter((r) => r.sales.mix_source === "copacker").length} of{" "}
          {monthRows.length} days — {fmtMoney(totals.mixUplift)} in extra mix cost.
        </p>
      )}

      {/* Charts — only once there's data this month */}
      {monthRows.length > 0 && (
        <>
          {totals.cups > 0 && (
            <p className="text-center text-[11px] text-muted">
              ≈{" "}
              <span className="font-semibold text-charcoal">
                {fmtMoney(round2(totals.net / totals.cups))}
              </span>{" "}
              per cup ·{" "}
              <span className="font-semibold text-charcoal">
                {Math.round(totals.cups / monthRows.length)}
              </span>{" "}
              cups/day avg
            </p>
          )}

          <Card>
            <SectionLabel>Profit by day</SectionLabel>
            <p className="mb-3 mt-1 text-[10px] text-muted/80">
              Tap a bar for margin and cup detail.
            </p>
            <ColumnChart
              ariaLabel="Netish profit for each day with sales this month"
              groups={chartRows.map((r) => ({
                label: String(Number(r.sales.work_date.slice(8))),
                values: [Math.max(0, r.p.profit)],
              }))}
              colors={[HUE]}
              detail={(i) => {
                const r = chartRows[i];
                if (!r) return "";
                const net = Number(r.sales.net_sales);
                const margin =
                  net > 0 ? Math.round((r.p.profit / net) * 100) : 0;
                const cups =
                  r.sales.mini_cups +
                  r.sales.regular_cups +
                  r.sales.super_cups +
                  (r.sales.pints ?? 0);
                return `${fmtDayShort(r.sales.work_date)} · ${fmtMoney(r.p.profit)} profit · ${margin}% of sales · ${cups} cups`;
              }}
            />
          </Card>

          {per100 && (
            <Card>
              <SectionLabel>Where each $100 of sales goes</SectionLabel>
              <div className="mt-3 grid grid-cols-4 gap-2 text-center">
                {(
                  [
                    ["Cups", per100.cogs],
                    ["Wages", per100.labor],
                    ["Fees", per100.fees],
                    ["Profit", per100.profit],
                  ] as const
                ).map(([label, v]) => (
                  <div key={label}>
                    <p className="text-[9px] font-semibold uppercase tracking-[0.2em] text-muted">
                      {label}
                    </p>
                    <p
                      className={`mt-0.5 font-display text-lg ${
                        label === "Profit"
                          ? v < 0
                            ? "text-[#a04a4a]"
                            : "text-[#5a7d4f]"
                          : ""
                      }`}
                    >
                      ${Number(v.toFixed(0))}
                    </p>
                  </div>
                ))}
              </div>
              <p className="mt-2 text-center text-[10px] text-muted/70">
                Landlord share is separate: ~${Number(per100.landlord.toFixed(0))}{" "}
                of each $100.
              </p>
            </Card>
          )}

          {totals.cups > 0 && (
            <Card>
              <SectionLabel>What you sold</SectionLabel>
              <p className="mb-3 mt-1 text-[10px] text-muted/80">
                Cup counts for the month — tap for share.
              </p>
              <ColumnChart
                ariaLabel="Units sold this month by item"
                fmtValue={(v) => String(Math.round(v))}
                groups={[
                  { label: "Mini", values: [totals.mini] },
                  { label: "Regular", values: [totals.regular] },
                  { label: "Super", values: [totals.super] },
                  { label: "Xtra top.", values: [totals.toppings] },
                ]}
                colors={[HUE]}
                detail={(i) => {
                  const items = [
                    ["Mini", totals.mini],
                    ["Regular", totals.regular],
                    ["Super", totals.super],
                    ["Extra toppings", totals.toppings],
                  ] as const;
                  const [name, v] = items[i] ?? ["", 0];
                  const pct =
                    totals.cups > 0 && i < 3
                      ? ` · ${Math.round((v / totals.cups) * 100)}% of cups`
                      : "";
                  return `${name}: ${v} sold${pct}`;
                }}
              />
            </Card>
          )}
        </>
      )}

      {/* Projections — collapsed; pure weekday averaging over entries */}
      {sales.length >= 3 && (
        <details className="group/proj">
          <summary className="cursor-pointer list-none text-center text-[10px] font-semibold uppercase tracking-[0.3em] text-muted transition hover:text-charcoal">
            <span className="group-open/proj:hidden">▸ Projected income</span>
            <span className="hidden group-open/proj:inline">
              ▾ Hide projected income
            </span>
          </summary>
          <Card className="mt-3">
            <div className="grid grid-cols-2 gap-2">
              <Card className="text-center">
                <p className="text-[9px] font-semibold uppercase tracking-[0.2em] text-muted">
                  This month · gross
                </p>
                <p className="mt-1 font-display text-lg">
                  {fmtMoney(projection.monthGross)}
                </p>
                <RangeLine r={simulation.monthGross} />
              </Card>
              <Card className="text-center">
                <p className="text-[9px] font-semibold uppercase tracking-[0.2em] text-muted">
                  This month · take-home
                </p>
                <p
                  className={`mt-1 font-display text-lg ${projection.monthTakeHome < 0 ? "text-[#a04a4a]" : "text-[#5a7d4f]"}`}
                >
                  {fmtMoney(projection.monthTakeHome)}
                </p>
                <RangeLine r={simulation.monthTakeHome} />
              </Card>
              <Card className="text-center">
                <p className="text-[9px] font-semibold uppercase tracking-[0.2em] text-muted">
                  Next 90 days · gross
                </p>
                <p className="mt-1 font-display text-lg">
                  {fmtMoney(projection.ninetyGross)}
                </p>
                <RangeLine r={simulation.ninetyGross} />
              </Card>
              <Card className="text-center">
                <p className="text-[9px] font-semibold uppercase tracking-[0.2em] text-muted">
                  Next 90 days · take-home
                </p>
                <p
                  className={`mt-1 font-display text-lg ${projection.ninetyTakeHome < 0 ? "text-[#a04a4a]" : "text-[#5a7d4f]"}`}
                >
                  {fmtMoney(projection.ninetyTakeHome)}
                </p>
                <RangeLine r={simulation.ninetyTakeHome} />
              </Card>
            </div>
            <p className="mt-2 text-center text-[10px] leading-relaxed text-muted/80">
              This month = {fmtMoney(projection.monthActualGross)} gross /{" "}
              {fmtMoney(projection.monthActualNet)} net logged so far +{" "}
              {projection.monthDaysProjected} estimated day
              {projection.monthDaysProjected === 1 ? "" : "s"}.
              <br />
              The big number averages your last {projection.sampleDays}{" "}
              logged days by day of week. Gross = net sales. Take-home = after cups,
              wages, card fees, the landlord&apos;s share, and rent (
              {fmtMoney(projection.monthRent)} this month,{" "}
              {fmtMoney(projection.ninetyRent)} across 90 days). Future days use
              the landlord rate that will apply on them, not the one your past
              days were billed at.
              {projection.zeroWeekdays.length > 0 &&
                projection.zeroWeekdays.length < 7 && (
                  <>
                    {" "}
                    {projection.zeroWeekdays.join("/")} project $0 (no data
                    yet).
                  </>
                )}
            </p>
            <p className="mt-2 border-t border-charcoal/10 pt-2 text-center text-[10px] leading-relaxed text-muted/70">
              The smaller range is a {simulation.trials.toLocaleString()}-run
              simulation that rebuilds each future day from a random past day
              of the same weekday — 8 in 10 runs landed inside it. It only
              captures normal day-to-day swing, not a slow season, a closure,
              or weather, so treat it as a floor on the uncertainty, not a
              promise.
              {simulation.thinWeekdays.length > 0 && (
                <>
                  {" "}
                  {simulation.thinWeekdays.join("/")} have only one day logged,
                  so they add no spread yet.
                </>
              )}
            </p>
          </Card>
        </details>
      )}

      {/* Cost settings */}
      <details className="group">
        <summary className="cursor-pointer list-none text-center text-[10px] font-semibold uppercase tracking-[0.3em] text-muted transition hover:text-charcoal">
          <span className="group-open:hidden">▸ Cost settings</span>
          <span className="hidden group-open:inline">▾ Hide cost settings</span>
        </summary>
        <Card className="mt-3">
          <div className="flex flex-col gap-2">
            {COST_FIELDS.map(([key, label]) => (
              <label
                key={key}
                className="flex items-center justify-between gap-3 text-sm"
              >
                <span className="text-muted">{label}</span>
                <input
                  type="number"
                  inputMode="decimal"
                  step="0.01"
                  min="0"
                  defaultValue={Number(settings[key])}
                  onBlur={(e) => saveSetting(key, e.target)}
                  aria-label={label}
                  className="w-24 border border-charcoal/25 bg-cream px-2 py-1 text-right text-sm outline-none focus:border-charcoal"
                />
              </label>
            ))}
          </div>
          <div className="mt-4 border-t border-charcoal/10 pt-3">
            <p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted">
              Landlord rate changes
            </p>
            <p className="mt-1 text-[10px] leading-relaxed text-muted/70">
              Each day is billed at the rate in force that day, so adding a
              change here never reprices a month already closed.
            </p>
            {(settings.landlord_rate_changes ?? []).length > 0 && (
              <ul className="mt-2 flex flex-col gap-1">
                {[...(settings.landlord_rate_changes ?? [])]
                  .sort((a, b) => a.from.localeCompare(b.from))
                  .map((c) => (
                    <li
                      key={c.from}
                      className="flex items-center justify-between gap-2 text-xs"
                    >
                      <span className="text-muted">
                        From{" "}
                        <span className="font-semibold text-charcoal">
                          {parseDateStr(c.from).toLocaleDateString("en-US", {
                            month: "short",
                            day: "numeric",
                            year: "numeric",
                          })}
                        </span>{" "}
                        · <span className="font-semibold text-charcoal">{c.pct}%</span>
                        {c.less_fees && (
                          <span className="text-muted"> less card fees</span>
                        )}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          void saveRateChanges(
                            (settings.landlord_rate_changes ?? []).filter(
                              (x) => x.from !== c.from,
                            ),
                          )
                        }
                        aria-label={`Remove the ${c.pct}% rate starting ${c.from}`}
                        className="text-muted transition hover:text-[#a04a4a]"
                      >
                        ×
                      </button>
                    </li>
                  ))}
              </ul>
            )}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                addRateChange(e.currentTarget);
              }}
              className="mt-2 flex flex-col gap-2"
            >
              <div className="flex items-end gap-2">
              <label className="flex flex-1 flex-col gap-1">
                <span className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted">
                  From
                </span>
                <input
                  type="date"
                  name="from"
                  required
                  aria-label="Rate change start date"
                  className={inputCls}
                />
              </label>
              <label className="flex w-16 flex-col gap-1">
                <span className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted">
                  %
                </span>
                <input
                  type="number"
                  name="pct"
                  step="0.01"
                  min="0"
                  max="100"
                  required
                  placeholder="8"
                  aria-label="New landlord share percentage"
                  className={inputCls}
                />
              </label>
              <button
                type="submit"
                className="border border-charcoal px-3 py-1.5 text-[10px] font-semibold uppercase tracking-[0.15em] text-charcoal transition hover:bg-charcoal hover:text-cream"
              >
                Add
              </button>
              </div>
              <label className="flex items-start gap-2 text-[10px] leading-relaxed text-muted">
                <input
                  type="checkbox"
                  name="less_fees"
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-charcoal"
                />
                <span>
                  Take the percentage after card fees. Their cut becomes the
                  rate on net sales minus the rate on that day&apos;s fees, so
                  they carry their share of Square&apos;s processing.
                </span>
              </label>
            </form>
          </div>

          <p className="mt-3 text-[10px] leading-relaxed text-muted/70">
            Seeded from your cost model (Nova Froyo Ruby.xlsx). Cup and mix
            costs apply to every day, past and future.
          </p>
        </Card>
      </details>

      {/* Entry modal */}
      {selDate && (
        <Modal
          title={parseDateStr(selDate).toLocaleDateString("en-US", {
            weekday: "long",
            month: "long",
            day: "numeric",
          })}
          onClose={closeDay}
        >
          <div className="flex flex-col gap-4">
            <div>
              <div className="flex items-baseline justify-between gap-3">
                <SectionLabel>Fill this day</SectionLabel>
                <button
                  type="button"
                  disabled={sqBusy}
                  onClick={pullDayFromSquare}
                  className="text-[10px] font-semibold uppercase tracking-[0.15em] text-charcoal underline underline-offset-2 transition hover:text-muted disabled:opacity-50"
                >
                  {sqBusy ? "Pulling…" : "Pull from Square"}
                </button>
              </div>
              <textarea
                value={paste}
                onChange={(e) => handlePaste(e.target.value)}
                placeholder="…or paste the whole sales-report email here — everything below fills in by itself. No AI, just pattern matching."
                rows={3}
                className={`${inputCls} mt-2 resize-y text-xs`}
              />
              <p className="mt-1 text-[10px] text-muted/80">
                Either way the numbers only land in the boxes below. Nothing is
                saved until you press Save.
              </p>
            </div>

            <div>
              <SectionLabel>Numbers</SectionLabel>
              <div className="mt-2 grid grid-cols-2 gap-2">
                {MONEY_FIELDS.map(([key, label]) => (
                  <label key={key} className="flex flex-col gap-1">
                    <span className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted">
                      {label}
                    </span>
                    <input
                      type="number"
                      inputMode="decimal"
                      step="0.01"
                      min="0"
                      placeholder="0.00"
                      value={form[key]}
                      onChange={(e) =>
                        setForm((prev) => ({ ...prev, [key]: e.target.value }))
                      }
                      aria-label={label}
                      className={inputCls}
                    />
                  </label>
                ))}
              </div>
              <div className="mt-2 grid grid-cols-3 gap-2 sm:grid-cols-5">
                {COUNT_FIELDS.map(([key, label]) => (
                  <label key={key} className="flex flex-col gap-1">
                    <span className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted">
                      {label}
                    </span>
                    <input
                      type="number"
                      inputMode="numeric"
                      step="1"
                      min="0"
                      placeholder="0"
                      value={form[key]}
                      onChange={(e) =>
                        setForm((prev) => ({ ...prev, [key]: e.target.value }))
                      }
                      aria-label={`${label} count`}
                      className={inputCls}
                    />
                  </label>
                ))}
              </div>
            </div>

            <div>
              <SectionLabel>Mix that day</SectionLabel>
              <div className="mt-2 grid grid-cols-2 gap-2" role="radiogroup" aria-label="Mix used that day">
                {MIX_OPTIONS.map((o) => {
                  const on = form.mix_source === o.value;
                  return (
                    <button
                      key={o.value}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      onClick={() =>
                        setForm((prev) => ({ ...prev, mix_source: o.value }))
                      }
                      className={`flex flex-col items-center gap-0.5 border px-2 py-2 text-xs transition ${
                        on
                          ? "border-charcoal bg-charcoal text-cream"
                          : "border-charcoal/25 text-muted hover:border-charcoal/60"
                      }`}
                    >
                      <span className="font-semibold">{o.label}</span>
                      <span className={`text-[9px] ${on ? "text-cream/70" : "text-muted/70"}`}>
                        {o.hint}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between gap-2">
                <SectionLabel>Weather</SectionLabel>
                <button
                  type="button"
                  disabled={wxBusy}
                  onClick={() => lookupWeather(selDate, true, salesByDate.get(selDate))}
                  className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted underline-offset-2 transition hover:text-charcoal disabled:opacity-50"
                >
                  {wxBusy ? "Looking up…" : "↻ Look up"}
                </button>
              </div>
              <div className="mt-2">
                <div className="flex gap-1" role="radiogroup" aria-label="Weather that day">
                  {WEATHER_OPTIONS.map((o) => {
                    const on = form.weather === o.value;
                    return (
                      <button
                        key={o.value}
                        type="button"
                        role="radio"
                        aria-checked={on}
                        aria-label={o.label}
                        title={o.label}
                        onClick={() =>
                          // Tapping the active one clears it.
                          setForm((prev) => ({
                            ...prev,
                            weather: prev.weather === o.value ? "" : o.value,
                          }))
                        }
                        className={`flex flex-1 flex-col items-center gap-0.5 border py-1.5 transition ${
                          on
                            ? "border-charcoal bg-charcoal text-cream"
                            : "border-charcoal/25 text-muted hover:border-charcoal/60"
                        }`}
                      >
                        <span aria-hidden="true" className="text-sm leading-none">
                          {o.icon}
                        </span>
                        <span className="text-[9px]">{o.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
              {/* Temperature is never typed — it comes from the day's actual
                  reading for the West Loop, so it stays comparable. */}
              <p className="mt-1.5 text-[10px] text-muted/70">
                {wxBusy ? (
                  "Looking up the West Loop…"
                ) : form.temp_f !== "" ? (
                  <>
                    High{" "}
                    <span className="font-semibold text-charcoal">
                      {form.temp_f}°F
                    </span>
                    {wxAuto ? " · from Open-Meteo" : " · saved with this day"} ·
                    tap a chip to change the condition
                  </>
                ) : (
                  "No temperature for this day — tap ↻ Look up to fetch it."
                )}
              </p>
            </div>

            {previewProfit && Number(form.net_sales) > 0 && (
              <p className="text-center text-xs text-muted">
                Est. profit:{" "}
                <span
                  className={`font-display text-base ${previewProfit.profit < 0 ? "text-[#a04a4a]" : "text-[#5a7d4f]"}`}
                >
                  {fmtMoney(previewProfit.profit)}
                </span>{" "}
                <span className="text-[10px]">
                  (cups {fmtMoney(previewProfit.cogs)} · wages{" "}
                  {fmtMoney(previewProfit.labor)})
                </span>
                {previewProfit.mixUplift > 0 && (
                  <span className="mt-0.5 block text-[10px] text-[#8a5a2b]">
                    Co-packer mix added {fmtMoney(previewProfit.mixUplift)} today
                  </span>
                )}
              </p>
            )}

            <button
              type="button"
              disabled={busy}
              onClick={saveSales}
              className={btnSolidCls}
            >
              Save
            </button>
            <p className="text-center text-[10px] text-muted/70">
              Saving with every field at 0 clears the day.
            </p>
          </div>
        </Modal>
      )}
    </div>
  );
}
