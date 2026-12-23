import { describe, expect, it } from "vitest";
import { D, performance, propose, replay, view, xirr, LedgerError } from "./engine";
import { entrySchema, type Entry, type LoggedEntry } from "./schema";
import { Decimal } from "decimal.js";

const source = { kind: "synthetic" as const };
const TODAY = "2026-12-01";
const parse = (e: unknown): Entry => entrySchema.parse(e);
const cash = (currency: string, settled: string | null, more: object = {}) => ({ currency, settled, receivable: "0", payable: "0", liability: "0", lineAvailable: null, ...more });
const snapshot = (date: string, money: object[], positions: object[] = [], accountId = "A") => ({ type: "snapshot", date, source, accountId, positions, cash: money });
const trade = (date: string, side: string, quantity: string, price: string, more: object = {}) =>
  ({ type: "trade", date, source, accountId: "A", instrumentId: "X", side, quantity, price, fee: "0", tax: "0", settleDate: date, ...more });
const move = (date: string, kind: string, amount: string, more: object = {}) => ({ type: "cash", date, source, accountId: "A", currency: "THB", kind, amount, ...more });
const mark = (date: string, price: string, instrumentId = "X") => ({ type: "mark", date, source, instrumentId, price });
const setup = [{ type: "portfolio", label: "Synthetic", baseCurrency: "THB", mode: "DEMO", legacyCapitalBase: "1000" },
  { type: "account", accountId: "A", label: "A" }, { type: "instrument", instrumentId: "X", name: "Synthetic X", assetType: "equity", currency: "THB" }];
function book(...entries: unknown[]): LoggedEntry[] { return add([], ...setup, ...entries); }
function add(log: LoggedEntry[], ...entries: unknown[]): LoggedEntry[] { return [...log, ...propose(log, entries.map(parse), TODAY).added]; }
const refusal = (fn: () => unknown) => { try { fn(); } catch (e) { return (e as LedgerError).issue?.code; } return null; };

describe("trades and settlement", () => {
  const log = book(snapshot("2026-11-01", [cash("THB", "10000")]), trade("2026-11-02", "buy", "100", "10", { fee: "1", settleDate: "2026-11-04" }), mark("2026-11-02", "10"));
  it("keeps NAV unchanged when a trade settles", () => {
    const before = view(log, "2026-11-03"), after = view(log, "2026-11-04");
    expect(before.totals.nav).toBe("9999");
    expect(before.cash[0]).toMatchObject({ settled: "10000", payable: "1001" });
    expect(after.totals.nav).toBe("9999");
    expect(after.cash[0]).toMatchObject({ settled: "8999", payable: "0" });
    expect(after.positions[0]).toMatchObject({ cost: "1001", averageCost: "10.01", unrealized: "-1" });
  });
  it("realises average cost on a sale, net of fee and tax", () => {
    const v = view(add(log, trade("2026-11-10", "sell", "40", "12", { fee: "2", tax: "1" }), mark("2026-11-10", "12")), "2026-11-10");
    expect(v.totals.realizedSinceBaseline).toBe("76.6"); // 480 - 3 - 400.4
    expect(v.positions[0]).toMatchObject({ quantity: "60", cost: "600.6" });
    expect(v.totals.nav).toBe("10196"); // 8999 + 477 + 720
  });
  it("leaves no residue after closing in thirds", () => {
    const v = view(book(snapshot("2026-11-01", [cash("THB", "100")]), trade("2026-11-02", "buy", "3", "10", { fee: "1" }),
      ...[1, 2, 3].map(n => trade(`2026-11-0${n + 2}`, "sell", "1", "10"))), "2026-11-10");
    expect(v.positions).toEqual([]);
    expect(v.totals).toMatchObject({ nav: "99", realizedSinceBaseline: "-1" });
  });
  it("refuses a sale beyond the holding, including one a void creates", () => {
    expect(refusal(() => add(log, trade("2026-11-05", "sell", "101", "10")))).toBe("sell_exceeds_holding");
    const sold = add(log, trade("2026-11-05", "sell", "100", "10")), buy = sold.find(l => l.entry.type === "trade")!.seq;
    expect(refusal(() => add(sold, { type: "void", seq: buy, reason: "entered twice" }))).toBe("sell_exceeds_holding");
  });
  it("does not book a trade already inside a later snapshot twice", () => {
    const v = view(add(log, snapshot("2026-11-03", [cash("THB", "10000", { payable: "1001" })], [{ instrumentId: "X", quantity: "100", cost: "1001", price: "10" }])), "2026-11-05");
    expect(v.cash[0]).toMatchObject({ settled: "8999", payable: "0" });
    expect(v.totals.nav).toBe("9999");
    expect(v.quality).toMatchObject({ reconciliation: "matched", issues: [] });
  });
});

describe("cash movements", () => {
  const log = book({ type: "account", accountId: "B", label: "B" }, snapshot("2026-11-01", [cash("THB", "1000")]), snapshot("2026-11-01", [cash("THB", "500")], [], "B"));
  const nav = (...e: unknown[]) => view(add(log, ...e), "2026-11-30").totals.nav;
  it("treats borrowing and internal transfers as neutral, and deposits and income as not", () => {
    expect(nav(move("2026-11-02", "borrow", "400"))).toBe("1500");
    expect(nav(move("2026-11-02", "borrow", "400"), move("2026-11-03", "repay", "400"))).toBe("1500");
    expect(nav({ type: "transfer", date: "2026-11-02", source, accountId: "A", toAccountId: "B", currency: "THB", amount: "300" })).toBe("1500");
    expect(nav(move("2026-11-02", "deposit", "100"))).toBe("1600");
    expect(nav(move("2026-11-02", "dividend", "10", { instrumentId: "X" }))).toBe("1510");
    expect(nav(move("2026-11-02", "fee", "10"))).toBe("1490");
  });
});

describe("unknown is not zero", () => {
  const held = [{ instrumentId: "X", quantity: "10", cost: null }];
  it("withholds NAV, cost and P&L when an input is missing", () => {
    const v = view(book(snapshot("2026-11-01", [cash("THB", null)], held)), "2026-11-01");
    expect(v.totals).toMatchObject({ nav: null, unrealized: null });
    expect(v.quality.coverage).toBe("partial");
    expect(v.quality.missing.map(m => m.code).sort()).toEqual(["missing_cost", "missing_price", "missing_settled"]);
    expect(v.weightBasis).toBe("priced_securities_only");
  });
  it("accepts a stated zero price as a value", () => {
    expect(view(book(snapshot("2026-11-01", [cash("THB", "5")], [{ ...held[0], cost: "100", price: "0" }])), "2026-11-01").totals.nav).toBe("5");
  });
  it("reports an account without a baseline and does not apply its trades", () => {
    const v = view(book(trade("2026-11-02", "buy", "1", "1")), "2026-11-30");
    expect(v.totals.nav).toBeNull();
    expect(v.positions).toEqual([]);
    expect(v.quality.issues[0].code).toBe("entry_without_baseline");
    expect(v.quality.reconciliation).toBe("no_baseline");
  });
  it("needs an FX rate for foreign value and uses the inverse when that is what is known", () => {
    const usd = book({ type: "instrument", instrumentId: "U", name: "U", assetType: "equity", currency: "USD" },
      snapshot("2026-11-01", [cash("USD", "10")], [{ instrumentId: "U", quantity: "1", cost: "80", price: "90" }]));
    expect(view(usd, "2026-11-01").totals.nav).toBeNull();
    expect(view(add(usd, { type: "fx_rate", date: "2026-11-01", source, base: "THB", quote: "USD", rate: "0.025" }), "2026-11-01").totals.nav).toBe("4000");
  });
  it("uses the newer of a recorded and an outside rate, and names the one used", () => {
    const log = book(snapshot("2026-11-01", [cash("USD", "10")]), { type: "fx_rate", date: "2026-11-01", source, base: "USD", quote: "THB", rate: "35" });
    const cached = (date: string) => view(log, "2026-11-03", { price: () => null, rate: () => ({ date, rate: new D(36), source: "cache" }) });
    expect(cached("2026-11-03")).toMatchObject({ totals: { nav: "360" }, fx: [{ currency: "USD", rate: "36", date: "2026-11-03", source: "cache" }] });
    expect(cached("2026-11-01")).toMatchObject({ totals: { nav: "350" }, fx: [{ rate: "35", source: "synthetic" }] });
  });
  it("flags stale prices", () => {
    const log = book(snapshot("2026-11-01", [cash("THB", "0")], [{ instrumentId: "X", quantity: "1", cost: "1", price: "2" }]));
    expect(view(log, "2026-11-08").quality.stale).toEqual([]);
    expect(view(log, "2026-11-09").quality.stale[0].code).toBe("stale_price");
  });
});

describe("instruments", () => {
  it("values a baht DR in baht and combines it with its issuer", () => {
    const v = view(book({ type: "instrument", instrumentId: "DR", name: "Synthetic DR", assetType: "dr", currency: "THB", issuer: "Acme", exposureCurrency: "USD" },
      { type: "instrument", instrumentId: "ORD", name: "Synthetic ORD", assetType: "equity", currency: "USD", issuer: "Acme" },
      { type: "fx_rate", date: "2026-11-01", source, base: "USD", quote: "THB", rate: "35" },
      snapshot("2026-11-01", [cash("THB", "0")], [{ instrumentId: "DR", quantity: "100", cost: "300", price: "3.5" }, { instrumentId: "ORD", quantity: "1", cost: "9", price: "10" }])), "2026-11-01");
    expect(v.totals.nav).toBe("700");
    expect(v.exposure.issuer).toEqual([{ key: "Acme", value: "700", weight: "1" }]);
    expect(v.exposure.currency).toEqual([{ key: "USD", value: "700", weight: "1" }]);
  });
  it("keeps value and cost through a split and ignores the pre-split price", () => {
    const log = book(snapshot("2026-11-01", [cash("THB", "0")], [{ instrumentId: "X", quantity: "10", cost: "80", price: "10" }]),
      { type: "split", date: "2026-11-05", source, instrumentId: "X", from: "1", to: "2" });
    expect(view(log, "2026-11-05").totals.nav).toBeNull();
    const v = view(add(log, mark("2026-11-05", "5")), "2026-11-05");
    expect(v.positions[0]).toMatchObject({ quantity: "20", cost: "80", value: "100", averageCost: "4" });
  });
  it("applies the price multiplier of a bond", () => {
    const v = view(book({ type: "instrument", instrumentId: "BD", name: "Bond", assetType: "bond", currency: "THB", multiplier: "0.01" },
      snapshot("2026-11-01", [cash("THB", "0")], [{ instrumentId: "BD", quantity: "100000", cost: "99000", price: "101.5" }])), "2026-11-01");
    expect(v.positions[0]).toMatchObject({ value: "101500", averageCost: "99", unrealized: "2500" });
  });
  it("uses the newer of a recorded mark and an outside price", () => {
    const log = book(snapshot("2026-11-01", [cash("THB", "0")], [{ instrumentId: "X", quantity: "1", cost: "1", price: "10" }]));
    const cached = (date: string) => view(log, "2026-11-03", { price: () => ({ date, price: "12", source: "cache" }), rate: () => null }).totals.nav;
    expect(cached("2026-11-03")).toBe("12");
    expect(cached("2026-11-01")).toBe("10");
  });
});

describe("snapshots and corrections", () => {
  const log = book(snapshot("2026-11-01", [cash("THB", "100")], [{ instrumentId: "X", quantity: "10", cost: "10", price: "1" }]));
  it("reports a difference instead of inventing trades", () => {
    const v = view(add(log, snapshot("2026-11-10", [cash("THB", "90")], [{ instrumentId: "X", quantity: "15", cost: "15", price: "1" }])), "2026-11-10");
    expect(v.quality.reconciliation).toBe("differences");
    expect(v.quality.openDifferences.map(d => d.detail)).toEqual(["quantity ledger 10 / statement 15", "settled ledger 100 / statement 90"]);
    expect(v.totals).toMatchObject({ nav: "105", realizedSinceBaseline: "0" });
  });
  it("corrects by voiding, and keeps the original in the log", () => {
    const fixed = add(log, { type: "void", seq: 4, reason: "typing error" }, snapshot("2026-11-01", [cash("THB", "200")]));
    expect(view(fixed, "2026-11-01").totals.nav).toBe("200");
    expect(fixed.find(l => l.seq === 4)).toBeDefined();
    expect(refusal(() => add(fixed, { type: "void", seq: 4, reason: "again" }))).toBe("already_voided");
    expect(refusal(() => add(log, { type: "void", seq: 2, reason: "remove it" }))).toBe("cannot_void");
    expect(refusal(() => add(log, snapshot("2026-11-01", [cash("THB", "200")])))).toBe("snapshot_exists_for_date");
  });
  it("skips a broker event already recorded and refuses a conflicting one", () => {
    const event = (amount: string) => move("2026-11-02", "deposit", amount, { source: { ...source, externalId: "E1" } });
    const once = add(log, event("5"));
    expect(propose(once, [parse(event("5"))], TODAY)).toMatchObject({ added: [], skipped: [{ code: "already_recorded" }] });
    expect(refusal(() => add(once, event("6")))).toBe("external_id_conflict");
    expect(propose(add(log, move("2026-11-02", "deposit", "5")), [parse(move("2026-11-02", "deposit", "5"))], TODAY).warnings[0].code).toBe("identical_entry_exists");
  });
  it("keeps real and synthetic data apart", () => {
    expect(refusal(() => add(log, move("2026-11-02", "deposit", "5", { source: { kind: "owner_declared" } })))).toBe("source_does_not_match_mode");
    const real = add([], { ...setup[0], mode: "REAL" }, ...setup.slice(1));
    expect(refusal(() => add(real, snapshot("2026-11-01", [cash("THB", "1")])))).toBe("source_does_not_match_mode");
    expect(refusal(() => add(log, setup[0]))).toBe("portfolio_already_defined");
  });
  it("refuses future records, floats and exponents", () => {
    expect(refusal(() => add(log, mark("2026-12-03", "1")))).toBe("future_date");
    for (const price of [1.5, "1e3", "1,000", "NaN", "-1"]) expect(entrySchema.safeParse({ ...mark("2026-11-01", "1"), price }).success, String(price)).toBe(false);
  });
});

describe("legacy metric", () => {
  it("is separate from NAV and unavailable without a current line", () => {
    const at = (line: string | null) => book(snapshot("2026-11-01", [cash("THB", "50", { lineAvailable: line })], [{ instrumentId: "X", quantity: "100", cost: "1", price: "9" }]));
    expect(view(at("300"), "2026-11-01")).toMatchObject({ totals: { nav: "950" }, legacyNetProfit: { value: "200" } });
    expect(view(at(null), "2026-11-01").legacyNetProfit).toMatchObject({ value: null, reason: "missing_line_available" });
    expect(view(add(at("300"), move("2026-11-02", "deposit", "1")), "2026-11-02").legacyNetProfit).toMatchObject({ value: null, reason: "line_available_older_than_last_activity" });
  });
});

describe("performance", () => {
  const log = book(snapshot("2026-11-01", [cash("THB", "0")], [{ instrumentId: "X", quantity: "100", cost: "1000", price: "10" }]),
    mark("2026-11-11", "11"), move("2026-11-11", "deposit", "1100"), mark("2026-11-21", "12.1"));
  it("removes external flows from the time-weighted return", () => {
    const p = performance(log, "2026-11-01", "2026-11-21");
    // 1000 -> 1100 (+10%), then 2200 -> 2310 (+5%).
    expect(p).toMatchObject({ reasons: [], twr: "0.155", netExternalFlow: "1100", investmentPnl: "210", endNav: "2310" });
    expect(p.history[0]).toMatchObject({ date: "2026-11-01", nav: "1000" });
    expect(p.history.at(-1)).toMatchObject({ date: "2026-11-21", nav: "2310" });
  });
  it("gives no return across an unexplained difference, a missing price or a new baseline", () => {
    const codes = (l: LoggedEntry[], from = "2026-11-01") => { const p = performance(l, from, "2026-11-21"); expect(p.twr).toBeNull(); return p.reasons.map(r => r.code); };
    expect(codes(add(log, snapshot("2026-11-15", [cash("THB", "1100")], [{ instrumentId: "X", quantity: "150", cost: "1", price: "11" }])))).toContain("unexplained_difference_in_period");
    expect(codes(log, "2026-10-20")).toContain("baseline_inside_period");
    expect(codes(add(book(snapshot("2026-11-01", [cash("THB", "0")], [{ instrumentId: "X", quantity: "1", cost: "1" }])), mark("2026-11-20", "1")))).toContain("incomplete_valuation");
  });
  it("solves XIRR only when one rate can", () => {
    const f = (date: string, amount: number) => ({ date, amount: new Decimal(amount) });
    expect(Number(xirr([f("2025-01-01", -100), f("2026-01-01", 110)]).value)).toBeCloseTo(0.1, 7);
    expect(xirr([f("2025-01-01", -100), f("2025-06-01", 300), f("2026-01-01", -210)]).reason).toBe("multiple_solutions_possible");
  });
});

it("gives the same result whatever order entries were recorded in", () => {
  const events = [trade("2026-11-02", "buy", "5", "10", { settleDate: "2026-11-04" }), trade("2026-11-03", "sell", "2", "11"), move("2026-11-03", "deposit", "7"), mark("2026-11-05", "12")];
  const at = (list: unknown[]) => { const v = view(book(snapshot("2026-11-01", [cash("THB", "100")]), ...list), "2026-11-05"); return [v.totals, v.positions, v.cash]; };
  const recorded = add(book(snapshot("2026-11-01", [cash("THB", "100")])), ...events);
  expect(replay(recorded, "2026-11-05").issues).toEqual([]);
  expect(at([events[3], events[2], events[0], events[1]])).toEqual(at(events));
});
