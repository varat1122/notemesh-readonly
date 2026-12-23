import { Decimal } from "decimal.js";
import type { Entry, EntryOf, LoggedEntry } from "./schema.ts";

/**
 * Deterministic portfolio accounting over the append-only log.
 *
 * Pure: no database, clock or network, so the server and the Artifact's demo
 * mode run the same calculation. Policy, versioned as METHOD:
 * - A snapshot is the state of one account at the END of its date. It replaces
 *   the derived state; anything dated on or before it is already inside it.
 *   A difference from the derived state is reported, never turned into trades.
 * - Trade-date accounting: an unsettled trade sits in payable/receivable and
 *   moves to cash on its settlement date, so settling never changes NAV.
 * - Weighted average cost per account and instrument, buy fees and taxes
 *   included. P&L is in the instrument currency; base figures use valuation FX.
 */
export const METHOD = "avg-cost-trade-date/v1";
export const STALE_DAYS = 7;

export const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_EVEN });
type Num = Decimal;
type Unknown = Num | null;
const dec = (v: string | null | undefined): Unknown => v == null ? null : new D(v);
const plus = (a: Unknown, b: Unknown): Unknown => a && b ? a.plus(b) : null;
const out = (v: Unknown, places = 12): string | null => v ? v.toDecimalPlaces(places).toFixed() : null;
const days = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000;

export type Mark = { price: string; date: string; source: string };
/** Latest price and exchange rate at or before a date from outside the log, or null. */
export interface PriceLookup {
  price(instrument: EntryOf<"instrument">, asOf: string): Mark | null;
  rate(from: string, to: string, asOf: string): Rate | null;
}
/** Units of the second currency per 1 of the first. */
export type Rate = { rate: Num; date: string; source: string };
export type Issue = { code: string; seq?: number; accountId?: string; instrumentId?: string; currency?: string; date?: string; detail?: string };

interface Position { quantity: Num; cost: Unknown }
interface Cash { settled: Unknown; receivable: Unknown; payable: Unknown; liability: Unknown; lineAvailable: Unknown }
interface Account { baseline: string; line: string; positions: Map<string, Position>; cash: Map<string, Cash>; touched: boolean }
interface Flow { date: string; currency: string; amount: Num }
interface Result { realized: Unknown; income: Num }
interface State {
  asOf: string;
  portfolio: EntryOf<"portfolio"> | null;
  accountDefs: Map<string, EntryOf<"account">>;
  instruments: Map<string, EntryOf<"instrument">>;
  accounts: Map<string, Account>;
  results: Map<string, Result>;
  flows: Flow[];
  baselines: { accountId: string; date: string }[];
  differences: Issue[];
  issues: Issue[];
}

export class LedgerError extends Error {
  readonly issue: Issue;
  constructor(issue: Issue) { super(`${issue.code}${issue.detail ? `: ${issue.detail}` : ""}`); this.name = "LedgerError"; this.issue = issue; }
}

/** Entries that still count: definitions, voids and voided rows are resolved here once. */
export function effective(log: LoggedEntry[]): LoggedEntry[] {
  const voided = new Set(log.flatMap(l => l.entry.type === "void" ? [l.entry.seq] : []));
  return log.filter(l => l.entry.type !== "void" && !voided.has(l.seq));
}

const emptyCash = (known: boolean): Cash => {
  const v = known ? new D(0) : null;
  return { settled: v, receivable: v, payable: v, liability: v, lineAvailable: null };
};

export function replay(log: LoggedEntry[], asOf: string): State {
  const state: State = { asOf, portfolio: null, accountDefs: new Map(), instruments: new Map(), accounts: new Map(),
    results: new Map(), flows: [], baselines: [], differences: [], issues: [] };
  type Step = { date: string; phase: number; seq: number; run: () => void };
  const steps: Step[] = [];
  const fail = (code: string, seq: number, more: Partial<Issue> = {}): never => { throw new LedgerError({ code, seq, ...more }); };

  const account = (accountId: string, seq: number): Account | null => {
    const a = state.accounts.get(accountId);
    if (a) return a;
    if (!state.issues.some(i => i.code === "entry_without_baseline" && i.seq === seq))
      state.issues.push({ code: "entry_without_baseline", accountId, seq });
    return null;
  };
  const cashOf = (a: Account, currency: string): Cash => {
    let c = a.cash.get(currency);
    // The statement did not list this currency, so it held none of it.
    if (!c) a.cash.set(currency, c = emptyCash(true));
    return c;
  };
  const move = (a: Account, currency: string, field: "settled" | "receivable" | "payable" | "liability", amount: Num) => {
    const c = cashOf(a, currency);
    c[field] = plus(c[field], amount);
    a.touched = true;
  };
  const resultOf = (key: string): Result => {
    let r = state.results.get(key);
    if (!r) state.results.set(key, r = { realized: new D(0), income: new D(0) });
    return r;
  };

  for (const { seq, entry: e } of effective(log)) {
    if (e.type === "portfolio") { state.portfolio = e; continue; }
    if (e.type === "account") { state.accountDefs.set(e.accountId, e); continue; }
    if (e.type === "instrument") { state.instruments.set(e.instrumentId, e); continue; }
    if (e.type === "mark" || e.type === "fx_rate" || e.type === "void" || e.date > asOf) continue;
    const at = (phase: number, run: () => void, date = e.date) => { if (date <= asOf) steps.push({ date, phase, seq, run }); };

    if (e.type === "split") at(0, () => {
      for (const a of state.accounts.values()) {
        const p = a.positions.get(e.instrumentId);
        if (p) { p.quantity = p.quantity.times(e.to).div(e.from); a.touched = true; }
      }
    });
    else if (e.type === "snapshot") at(3, () => {
      const before = state.accounts.get(e.accountId);
      if (before) state.differences.push(...compare(before, e, seq));
      else state.baselines.push({ accountId: e.accountId, date: e.date });
      state.accounts.set(e.accountId, { baseline: before?.baseline ?? e.date, line: e.date, touched: false,
        positions: new Map(e.positions.map(p => [p.instrumentId, { quantity: new D(p.quantity), cost: dec(p.cost) }])),
        cash: new Map(e.cash.map(c => [c.currency, { settled: dec(c.settled), receivable: dec(c.receivable), payable: dec(c.payable),
          liability: dec(c.liability), lineAvailable: dec(c.lineAvailable) }])) });
    });
    else if (e.type === "trade") {
      const instrument = () => state.instruments.get(e.instrumentId) ?? fail("unknown_instrument", seq, { instrumentId: e.instrumentId });
      const gross = () => new D(e.quantity).times(e.price).times(instrument().multiplier ?? 1);
      const net = () => e.side === "buy" ? gross().plus(e.fee).plus(e.tax) : gross().minus(e.fee).minus(e.tax);
      const field = e.side === "buy" ? "payable" as const : "receivable" as const;
      at(2, () => {
        const a = account(e.accountId, seq);
        if (!a) return;
        const quantity = new D(e.quantity), held = a.positions.get(e.instrumentId);
        if (e.side === "buy") {
          a.positions.set(e.instrumentId, { quantity: (held?.quantity ?? new D(0)).plus(quantity), cost: held ? plus(held.cost, net()) : net() });
        } else {
          if (!held || held.quantity.lt(quantity)) return fail("sell_exceeds_holding", seq, { accountId: e.accountId, instrumentId: e.instrumentId,
            detail: `held ${held?.quantity.toFixed() ?? "0"}, sold ${e.quantity}` });
          const rest = held.quantity.minus(quantity);
          // Closing the position takes all the remaining cost, leaving no rounding residue.
          const released = held.cost && (rest.isZero() ? held.cost : held.cost.times(quantity).div(held.quantity));
          const r = resultOf(e.instrumentId);
          r.realized = plus(r.realized, released && net().minus(released));
          if (rest.isZero()) a.positions.delete(e.instrumentId);
          else a.positions.set(e.instrumentId, { quantity: rest, cost: held.cost && released && held.cost.minus(released) });
        }
        move(a, instrument().currency, field, net());
      });
      // Runs before same-day trades. A snapshot in between may already have netted the amount.
      at(e.settleDate === e.date ? 2.5 : 1, () => {
        const a = state.accounts.get(e.accountId);
        if (!a) return;
        const c = cashOf(a, instrument().currency), pending = c[field];
        if (pending === null) return;
        if (pending.lt(net())) { state.issues.push({ code: "settlement_not_in_snapshot", seq, accountId: e.accountId, currency: instrument().currency }); return; }
        c[field] = pending.minus(net());
        c.settled = plus(c.settled, e.side === "buy" ? net().neg() : net());
        a.touched = true;
      }, e.settleDate);
    }
    else if (e.type === "cash") at(2, () => {
      const a = account(e.accountId, seq);
      if (!a) return;
      const amount = new D(e.amount), incoming = ["deposit", "dividend", "interest", "borrow"].includes(e.kind);
      move(a, e.currency, "settled", incoming ? amount : amount.neg());
      if (e.kind === "borrow") move(a, e.currency, "liability", amount);
      if (e.kind === "repay") move(a, e.currency, "liability", amount.neg());
      if (e.kind === "deposit" || e.kind === "withdrawal") state.flows.push({ date: e.date, currency: e.currency, amount: incoming ? amount : amount.neg() });
      if (["dividend", "interest", "fee", "tax"].includes(e.kind)) {
        const r = resultOf(e.instrumentId ?? `cash:${e.currency}`);
        r.income = r.income.plus(incoming ? amount : amount.neg());
      }
    });
    else if (e.type === "transfer") at(2, () => {
      // Each side applies on its own: one account's snapshot may already contain it.
      const from = account(e.accountId, seq), to = account(e.toAccountId, seq);
      if (from) move(from, e.currency, "settled", new D(e.amount).neg());
      if (to) move(to, e.currency, "settled", new D(e.amount));
    });
    else if (e.type === "fx") at(2, () => {
      const a = account(e.accountId, seq);
      if (!a) return;
      move(a, e.sellCurrency, "settled", new D(e.sellAmount).neg());
      move(a, e.buyCurrency, "settled", new D(e.buyAmount));
    });
  }
  // Within a day: splits, settlements, activity, then the end-of-day snapshot.
  steps.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : a.phase - b.phase || a.seq - b.seq);
  // An account's first snapshot is the start of its history. Earlier activity is
  // kept in the log but is already inside that baseline.
  const first = new Map<string, string>();
  for (const { entry: e } of effective(log)) if (e.type === "snapshot" && e.date <= asOf && e.date < (first.get(e.accountId) ?? "9999")) first.set(e.accountId, e.date);
  for (const s of steps) s.run();
  state.issues = state.issues.map(i => {
    const e = log.find(l => l.seq === i.seq)?.entry;
    return i.code === "entry_without_baseline" && e && "date" in e && first.has(i.accountId!) && e.date <= first.get(i.accountId!)!
      ? { ...i, code: "entry_inside_baseline" } : i;
  });
  return state;
}

function compare(before: Account, e: EntryOf<"snapshot">, seq: number): Issue[] {
  const issues: Issue[] = [], base = { code: "snapshot_difference", seq, accountId: e.accountId, date: e.date };
  const stated = new Map(e.positions.map(p => [p.instrumentId, p.quantity]));
  for (const instrumentId of new Set([...before.positions.keys(), ...stated.keys()])) {
    const derived = before.positions.get(instrumentId)?.quantity ?? new D(0), reported = stated.get(instrumentId) ?? "0";
    if (!derived.eq(reported)) issues.push({ ...base, instrumentId, detail: `quantity ledger ${derived.toFixed()} / statement ${reported}` });
  }
  const cash = new Map(e.cash.map(c => [c.currency, c]));
  for (const currency of new Set([...before.cash.keys(), ...cash.keys()])) for (const field of ["settled", "receivable", "payable", "liability"] as const) {
    const derived = before.cash.has(currency) ? before.cash.get(currency)![field] : new D(0);
    const reported = cash.has(currency) ? cash.get(currency)![field] : "0";
    if (derived && reported !== null && !derived.eq(reported)) issues.push({ ...base, currency, detail: `${field} ledger ${derived.toFixed()} / statement ${reported}` });
  }
  return issues;
}

/** Prices and FX known to the log, plus an optional outside price source. */
function quotes(log: LoggedEntry[], external?: PriceLookup) {
  const marks = new Map<string, (Mark & { seq: number })[]>(), rates = new Map<string, { date: string; rate: string; source: string; seq: number }[]>();
  const add = <T>(map: Map<string, T[]>, key: string, value: T) => { const list = map.get(key); if (list) list.push(value); else map.set(key, [value]); };
  const splits: EntryOf<"split">[] = [];
  for (const { seq, entry: e } of effective(log)) {
    if (e.type === "mark") add(marks, e.instrumentId, { date: e.date, price: e.price, source: e.source.kind, seq });
    if (e.type === "snapshot") for (const p of e.positions) if (p.price != null) add(marks, p.instrumentId, { date: e.date, price: p.price, source: e.source.kind, seq });
    if (e.type === "fx_rate") add(rates, `${e.base}/${e.quote}`, { date: e.date, rate: e.rate, source: e.source.kind, seq });
    if (e.type === "split") splits.push(e);
  }
  const latest = <T extends { date: string; seq: number }>(list: T[] | undefined, asOf: string) =>
    list?.filter(m => m.date <= asOf).reduce<T | null>((a, b) => !a || b.date > a.date || (b.date === a.date && b.seq > a.seq) ? b : a, null) ?? null;
  return {
    price(instrument: EntryOf<"instrument">, asOf: string): Mark | null {
      const own = latest(marks.get(instrument.instrumentId), asOf), other = external?.price(instrument, asOf) ?? null;
      // A recorded mark wins a tie: it is the figure the owner or broker stated.
      const best = other && (!own || other.date > own.date) ? other : own;
      if (!best) return null;
      // A price from before a split does not belong to the quantity after it.
      if (splits.some(s => s.instrumentId === instrument.instrumentId && s.date > best.date && s.date <= asOf)) return null;
      return { date: best.date, price: best.price, source: best.source };
    },
    rate(from: string, to: string, asOf: string): Rate | null {
      if (from === to) return { rate: new D(1), date: asOf, source: "identity" };
      const direct = latest(rates.get(`${from}/${to}`), asOf), inverse = latest(rates.get(`${to}/${from}`), asOf);
      const own = direct && (!inverse || direct.date >= inverse.date) ? { rate: new D(direct.rate), date: direct.date, source: direct.source }
        : inverse && { rate: new D(1).div(inverse.rate), date: inverse.date, source: inverse.source };
      const other = external?.rate(from, to, asOf) ?? null;
      return other && (!own || other.date > own.date) ? other : own;
    },
  };
}
type Quotes = ReturnType<typeof quotes>;

function valuate(state: State, q: Quotes) {
  const base = state.portfolio?.baseCurrency ?? "THB", missing: Issue[] = [], stale: Issue[] = [];
  const noted = new Set<string>(), rates: ({ currency: string } & Rate)[] = [];
  const fx = (currency: string): Num | null => {
    const r = q.rate(currency, base, state.asOf);
    if (!noted.has(currency)) {
      noted.add(currency);
      if (r && currency !== base) rates.push({ currency, ...r });
      if (!r) missing.push({ code: "missing_fx", currency });
      else if (days(r.date, state.asOf) > STALE_DAYS) stale.push({ code: "stale_fx", currency, date: r.date });
    }
    return r?.rate ?? null;
  };
  const convert = (v: Unknown, currency: string): Unknown => v && (v.isZero() ? v : fx(currency) && v.times(fx(currency)!));

  const held = new Map<string, { quantity: Num; cost: Unknown; accounts: string[] }>();
  for (const [accountId, a] of state.accounts) for (const [instrumentId, p] of a.positions) {
    const h = held.get(instrumentId);
    if (h) { h.quantity = h.quantity.plus(p.quantity); h.cost = plus(h.cost, p.cost); h.accounts.push(accountId); }
    else held.set(instrumentId, { quantity: p.quantity, cost: p.cost, accounts: [accountId] });
  }
  const positions = [...held].map(([instrumentId, h]) => {
    const i = state.instruments.get(instrumentId);
    if (!i) throw new LedgerError({ code: "unknown_instrument", instrumentId });
    const mark = q.price(i, state.asOf);
    if (!mark) missing.push({ code: "missing_price", instrumentId });
    else if (days(mark.date, state.asOf) > STALE_DAYS) stale.push({ code: "stale_price", instrumentId, date: mark.date });
    if (!h.cost) missing.push({ code: "missing_cost", instrumentId });
    const value = mark && h.quantity.times(mark.price).times(i.multiplier ?? 1);
    return { i, h, mark, value, baseValue: convert(value, i.currency), unrealized: value && h.cost && value.minus(h.cost) };
  });
  const cash = [...state.accounts].flatMap(([accountId, a]) => [...a.cash].map(([currency, c]) => {
    for (const field of ["settled", "receivable", "payable", "liability"] as const)
      if (c[field] === null) missing.push({ code: `missing_${field}`, accountId, currency });
    const net = plus(plus(c.settled, c.receivable), plus(c.payable, c.liability)?.neg() ?? null);
    return { accountId, currency, c, net, baseNet: convert(net, currency) };
  }));
  const total = (list: Unknown[]): Num => list.reduce<Num>((a, b) => b ? a.plus(b) : a, new D(0));
  const complete = state.accounts.size > 0 && [...state.accountDefs.keys()].every(k => state.accounts.has(k)) &&
    positions.every(p => p.baseValue) && cash.every(c => c.baseNet);
  const securities = total(positions.map(p => p.baseValue)), netCash = total(cash.map(c => c.baseNet));
  return { base, missing, stale, rates, positions, cash, convert, securities, netCash, complete, nav: complete ? securities.plus(netCash) : null };
}

export function view(log: LoggedEntry[], asOf: string, external?: PriceLookup) {
  const state = replay(log, asOf), q = quotes(log, external), v = valuate(state, q);
  for (const accountId of state.accountDefs.keys()) if (!state.accounts.has(accountId)) v.missing.push({ code: "missing_baseline", accountId });

  const known = v.nav ?? v.securities;
  const weight = (x: Unknown) => x && known.gt(0) ? out(x.div(known), 6) : null;
  const exposure = (label: (i: EntryOf<"instrument">) => string | undefined) => {
    const groups = new Map<string, Num>();
    for (const p of v.positions) if (p.baseValue) {
      const k = label(p.i) ?? "unclassified";
      groups.set(k, (groups.get(k) ?? new D(0)).plus(p.baseValue));
    }
    return [...groups].sort((a, b) => b[1].cmp(a[1])).map(([key, value]) => ({ key, value: out(value), weight: weight(value) }));
  };
  const sumBase = (pick: (instrumentId: string) => { value: Unknown; currency: string }, keys: string[]) =>
    keys.reduce<Unknown>((a, k) => { const x = pick(k); return plus(a, v.convert(x.value, x.currency)); }, new D(0));
  const currencyOf = (k: string) => k.startsWith("cash:") ? k.slice(5) : state.instruments.get(k)?.currency ?? v.base;
  const results = [...state.results.keys()];
  const latest = [...state.accounts].map(([accountId, a]) => ({ accountId, date: a.line }));
  const open = state.differences.filter(d => latest.some(l => l.accountId === d.accountId && l.date === d.date));
  const lines = v.cash.map(c => v.convert(c.c.lineAvailable, c.currency));
  const lineAvailable = lines.length ? lines.reduce<Unknown>((a, b) => plus(a, b), new D(0)) : null;
  // Line available is only known on the statement date, so later activity invalidates it.
  const lineCurrent = [...state.accounts.values()].every(a => !a.touched);
  const capital = dec(state.portfolio?.legacyCapitalBase);

  return {
    schemaVersion: "ios.portfolio.view/v1", method: METHOD, asOf,
    revision: log.reduce((n, l) => Math.max(n, l.seq), 0),
    label: state.portfolio?.label ?? null, mode: state.portfolio?.mode ?? null, baseCurrency: v.base,
    quality: {
      coverage: v.complete ? "complete" as const : "partial" as const,
      reconciliation: !state.accounts.size ? "no_baseline" as const : open.length ? "differences" as const
        : state.differences.length || state.baselines.length < effective(log).filter(l => l.entry.type === "snapshot" && l.entry.date <= asOf).length
          ? "matched" as const : "baseline_only" as const,
      missing: v.missing, stale: v.stale, issues: state.issues, openDifferences: open, pastDifferences: state.differences.filter(d => !open.includes(d)),
    },
    totals: {
      nav: out(v.nav), knownSecurities: out(v.securities), knownNetCash: out(v.netCash),
      unrealized: v.positions.every(p => p.unrealized) ? out(sumBase(k => { const p = v.positions.find(x => x.i.instrumentId === k)!; return { value: p.unrealized, currency: p.i.currency }; }, v.positions.map(p => p.i.instrumentId))) : null,
      realizedSinceBaseline: out(sumBase(k => ({ value: state.results.get(k)!.realized, currency: currencyOf(k) }), results)),
      incomeSinceBaseline: out(sumBase(k => ({ value: state.results.get(k)!.income, currency: currencyOf(k) }), results)),
    },
    fx: v.rates.map(r => ({ currency: r.currency, rate: out(r.rate), date: r.date, source: r.source })),
    weightBasis: v.nav ? "nav" as const : "priced_securities_only" as const,
    accounts: [...state.accountDefs.values()].map(a => ({ accountId: a.accountId, label: a.label, broker: a.broker ?? null,
      baseline: state.accounts.get(a.accountId)?.baseline ?? null, lastSnapshot: state.accounts.get(a.accountId)?.line ?? null })),
    positions: v.positions.sort((a, b) => (b.baseValue ?? new D(-1)).cmp(a.baseValue ?? new D(-1))).map(p => ({
      instrumentId: p.i.instrumentId, name: p.i.name, assetType: p.i.assetType, currency: p.i.currency, issuer: p.i.issuer ?? null, accounts: p.h.accounts,
      quantity: p.h.quantity.toFixed(), cost: out(p.h.cost), averageCost: out(p.h.cost && p.h.cost.div(p.h.quantity).div(p.i.multiplier ?? 1), 6),
      mark: p.mark, value: out(p.value), baseValue: out(p.baseValue), unrealized: out(p.unrealized),
      unrealizedPct: p.unrealized && p.h.cost?.gt(0) ? out(p.unrealized.div(p.h.cost), 6) : null, weight: weight(p.baseValue),
    })),
    cash: v.cash.map(c => ({ accountId: c.accountId, currency: c.currency, settled: out(c.c.settled), receivable: out(c.c.receivable),
      payable: out(c.c.payable), liability: out(c.c.liability), lineAvailable: out(c.c.lineAvailable), net: out(c.net), baseNet: out(c.baseNet) })),
    exposure: {
      issuer: exposure(i => i.issuer ?? i.name), sector: exposure(i => i.sector), country: exposure(i => i.country),
      assetType: exposure(i => i.assetType), currency: exposure(i => i.exposureCurrency ?? i.currency),
    },
    legacyNetProfit: capital && {
      formula: "Market Value + Line Available - capital base", capitalBase: out(capital),
      value: lineCurrent && v.positions.every(p => p.baseValue) ? out(plus(v.securities, lineAvailable)?.minus(capital) ?? null) : null,
      reason: !lineCurrent ? "line_available_older_than_last_activity" : !lineAvailable ? "missing_line_available" : null,
    },
  };
}
export type PortfolioView = ReturnType<typeof view>;

/**
 * Return between two dates, or the reason there is none.
 *
 * TWR chains sub-periods at every external flow, with the flow taken at the end
 * of its day. It needs a complete, fresh valuation on each of those dates; two
 * snapshots without the flows between them are not a return.
 */
export function performance(log: LoggedEntry[], from: string, to: string, external?: PriceLookup) {
  const q = quotes(log, external), end = replay(log, to), base = end.portfolio?.baseCurrency ?? "THB", reasons: Issue[] = [];
  if (from >= to) reasons.push({ code: "invalid_period" });
  reasons.push(...end.differences.filter(d => d.date! > from).map(d => ({ ...d, code: "unexplained_difference_in_period" })));
  reasons.push(...end.baselines.filter(b => b.date > from).map(b => ({ code: "baseline_inside_period", accountId: b.accountId, date: b.date })));
  reasons.push(...end.issues.filter(i => i.code === "entry_without_baseline" || i.code === "settlement_not_in_snapshot"));

  const flows = new Map<string, Num>();
  for (const f of end.flows) if (f.date > from) {
    const r = q.rate(f.currency, base, f.date);
    if (!r || days(r.date, f.date) > STALE_DAYS) reasons.push({ code: "missing_flow_fx", currency: f.currency, date: f.date });
    else flows.set(f.date, (flows.get(f.date) ?? new D(0)).plus(f.amount.times(r.rate)));
  }
  const points = [...new Set([from, ...flows.keys(), to])].sort().map(date => {
    const v = valuate(replay(log, date), q);
    if (!v.nav) reasons.push({ code: "incomplete_valuation", date });
    else if (v.stale.length) reasons.push({ code: "stale_valuation", date });
    return { date, nav: v.nav, flow: date === from ? new D(0) : flows.get(date) ?? new D(0) };
  });
  const netFlow = [...flows.values()].reduce((a, b) => a.plus(b), new D(0));
  let twr: Unknown = null;
  if (!reasons.length) {
    let growth: Num = new D(1);
    for (let i = 1; i < points.length; i++) {
      const start = points[i - 1].nav!;
      if (start.lte(0)) { reasons.push({ code: "non_positive_start_value", date: points[i - 1].date }); break; }
      growth = growth.times(points[i].nav!.minus(points[i].flow).div(start));
    }
    if (!reasons.length) twr = growth.minus(1);
  }
  const ok = !reasons.length, first = points[0]?.nav, last = points.at(-1)?.nav;
  return {
    method: "twr-chain-linked-end-of-day-flows/v1", from, to, baseCurrency: base, reasons,
    startNav: out(first ?? null), endNav: out(last ?? null), netExternalFlow: out(netFlow),
    investmentPnl: ok && first && last ? out(last.minus(first).minus(netFlow)) : null,
    twr: out(twr, 10),
    xirr: ok && first && last ? xirr([{ date: from, amount: first.neg() }, ...[...flows].map(([date, f]) => ({ date, amount: f.neg() })), { date: to, amount: last }]) : { value: null, reason: "period_not_measurable" },
    points: points.map(p => ({ date: p.date, nav: out(p.nav), flow: out(p.flow) })),
    history: from < to ? sample(from, to).map(date => {
      const v = valuate(replay(log, date), q);
      return { date, nav: out(v.nav), fresh: !!v.nav && !v.stale.length };
    }) : [],
  };
}

/** At most 61 evenly spaced dates, both ends included. */
function sample(from: string, to: string): string[] {
  const length = days(from, to), step = Math.ceil(length / 60), dates: string[] = [];
  for (let d = length; d > 0; d -= step) dates.push(new Date(Date.parse(from) + d * 86_400_000).toISOString().slice(0, 10));
  return [from, ...dates.reverse()];
}

/** Investor perspective: money in is negative. Refuses when more than one rate could solve it. */
export function xirr(flows: { date: string; amount: Num }[]): { value: string | null; reason: string | null } {
  const sorted = [...flows].filter(f => !f.amount.isZero()).sort((a, b) => a.date.localeCompare(b.date));
  const signs = sorted.map(f => f.amount.isPositive()).filter((s, i, all) => i === 0 || s !== all[i - 1]).length - 1;
  if (signs !== 1) return { value: null, reason: signs < 1 ? "no_solution" : "multiple_solutions_possible" };
  const start = sorted[0].date;
  const npv = (rate: number) => sorted.reduce((sum, f) => sum + f.amount.toNumber() / (1 + rate) ** (days(start, f.date) / 365), 0);
  let low = -0.9999, high = 1;
  while (npv(low) * npv(high) > 0 && high < 1e6) high *= 10;
  if (npv(low) * npv(high) > 0) return { value: null, reason: "no_solution" };
  for (let i = 0; i < 200; i++) { const mid = (low + high) / 2; if (npv(low) * npv(mid) <= 0) high = mid; else low = mid; }
  return { value: ((low + high) / 2).toFixed(8), reason: null };
}

/** Stable JSON, so equal content always hashes and compares equal. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : 1)
    .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value);
}

/**
 * Check new entries against the log and return what would be appended.
 * Throws LedgerError on anything that must not be recorded.
 */
export function propose(log: LoggedEntry[], entries: Entry[], today: string): { added: LoggedEntry[]; skipped: Issue[]; warnings: Issue[] } {
  const added: LoggedEntry[] = [], skipped: Issue[] = [], warnings: Issue[] = [];
  const live = effective(log), voided = new Set(log.flatMap(l => l.entry.type === "void" ? [l.entry.seq] : []));
  const bySeq = new Map(log.map(l => [l.seq, l.entry]));
  const accounts = new Set<string>(), instruments = new Map<string, EntryOf<"instrument">>(), externals = new Map<string, Entry>(), seen = new Set<string>();
  let mode: "REAL" | "DEMO" | null = null, seq = log.reduce((n, l) => Math.max(n, l.seq), 0);
  const used = new Set<string>(), externalKey = (e: Entry) => "source" in e && e.source.externalId
    ? `${e.type}|${"accountId" in e ? e.accountId : ""}|${e.source.externalId}` : null;
  const index = (e: Entry) => {
    if (e.type === "portfolio") mode = e.mode;
    if (e.type === "account") accounts.add(e.accountId);
    if (e.type === "instrument") instruments.set(e.instrumentId, e);
    const key = externalKey(e);
    if (key) externals.set(key, e);
    if (e.type === "trade" || e.type === "split" || e.type === "mark") used.add(e.instrumentId);
    if (e.type === "snapshot") for (const p of e.positions) used.add(p.instrumentId);
    seen.add(canonical(e));
  };
  for (const l of live) index(l.entry);
  // UTC+14 is already on the next date; anything later is not a record of a past event.
  const latest = new Date(Date.parse(today) + 86_400_000).toISOString().slice(0, 10);

  entries.forEach((e, item) => {
    const refuse = (code: string, detail?: string): never => { throw new LedgerError({ code, detail: `entry ${item + 1}${detail ? `, ${detail}` : ""}` }); };
    const needAccount = (accountId: string) => { if (!accounts.has(accountId)) refuse("unknown_account", accountId); };
    const needInstrument = (instrumentId: string) => { if (!instruments.has(instrumentId)) refuse("unknown_instrument", instrumentId); };
    if ((e.type === "portfolio") !== (seq === 0)) refuse(seq === 0 ? "portfolio_must_come_first" : "portfolio_already_defined");
    const key = externalKey(e), known = key && externals.get(key);
    if (known) {
      if (canonical(known) !== canonical(e)) refuse("external_id_conflict", key!);
      skipped.push({ code: "already_recorded", detail: `entry ${item + 1}, ${key}` });
      return;
    }
    if ("source" in e) {
      if ((e.source.kind === "synthetic") !== (mode === "DEMO")) refuse("source_does_not_match_mode", `${e.source.kind} in ${mode}`);
      if (e.date > latest) refuse("future_date", e.date);
    }
    if ("accountId" in e && e.type !== "account") needAccount(e.accountId);
    if (e.type === "instrument") {
      const before = instruments.get(e.instrumentId);
      if (before && used.has(e.instrumentId) && (before.currency !== e.currency || (before.multiplier ?? "1") !== (e.multiplier ?? "1"))) refuse("instrument_terms_in_use", e.instrumentId);
    }
    if (e.type === "trade" || e.type === "split" || e.type === "mark") needInstrument(e.instrumentId);
    if (e.type === "cash" && e.instrumentId) needInstrument(e.instrumentId);
    if (e.type === "trade" && e.settleDate < e.date) refuse("settlement_before_trade");
    if (e.type === "transfer") { needAccount(e.toAccountId); if (e.accountId === e.toAccountId) refuse("transfer_to_same_account"); }
    if (e.type === "fx" && e.sellCurrency === e.buyCurrency || e.type === "fx_rate" && e.base === e.quote) refuse("same_currency");
    if (e.type === "snapshot") {
      for (const p of e.positions) needInstrument(p.instrumentId);
      if (new Set(e.positions.map(p => p.instrumentId)).size !== e.positions.length || new Set(e.cash.map(c => c.currency)).size !== e.cash.length) refuse("repeated_line_in_snapshot");
      if ([...live, ...added].some(l => l.entry.type === "snapshot" && l.entry.accountId === e.accountId && l.entry.date === e.date &&
        !voided.has(l.seq))) refuse("snapshot_exists_for_date", `${e.accountId} ${e.date}; void it first to correct it`);
    }
    if (e.type === "void") {
      const target = bySeq.get(e.seq);
      if (!target || !("date" in target)) refuse("cannot_void", `seq ${e.seq}`);
      if (voided.has(e.seq)) refuse("already_voided", `seq ${e.seq}`);
      voided.add(e.seq);
      const targetKey = externalKey(target!);
      if (targetKey) externals.delete(targetKey);
    } else if ("date" in e && seen.has(canonical(e))) warnings.push({ code: "identical_entry_exists", detail: `entry ${item + 1}` });
    index(e);
    added.push({ seq: ++seq, entry: e });
  });
  // Replaying everything, including settlements still to come, catches a sale
  // that a late or voided entry makes impossible.
  const after = replay([...log, ...added], "9999-12-31"), before = new Set(log.map(l => l.seq));
  warnings.push(...after.issues.filter(i => i.seq && !before.has(i.seq)), ...after.differences.filter(d => !before.has(d.seq!)));
  return { added, skipped, warnings };
}
