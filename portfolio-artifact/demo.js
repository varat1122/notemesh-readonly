// Synthetic portfolio. Every name, price and amount here is invented for testing the app.
import { propose, view } from "./engine.js";

export const DAY = "2026-12-18";
const START = "2026-06-30";
const source = { kind: "synthetic" };
const cash = (currency, settled, liability, lineAvailable, payable = "0", receivable = "0") => ({ currency, settled, receivable, payable, liability, lineAvailable });

// id, name, type, currency, sector, country, issuer, economic currency, account, opening quantity, unit cost, first price, last price, swing
const instruments = [
  ["TH-ENERGY", "ตัวอย่าง พลังงาน", "equity", "THB", "พลังงาน", "ไทย", null, null, "TH", 14000, 31.2, 33.5, 36.75, 0.05],
  ["TH-BANK", "ตัวอย่าง ธนาคาร", "equity", "THB", "การเงิน", "ไทย", null, null, "TH", 3200, 148, 152, 171.5, 0.03],
  ["DR-CHIP", "ตัวอย่าง DR ชิป", "dr", "THB", "เทคโนโลยี", "สหรัฐฯ", "Example Chip Inc.", "USD", "TH", 52000, 6.1, 7.05, 9.3, -0.08],
  ["TH-BOND", "ตัวอย่าง หุ้นกู้ 2029", "bond", "THB", "ตราสารหนี้", "ไทย", null, null, "TH", 500000, 100, 100.4, 101.2, 0.004],
  ["US-CHIP", "Example Chip Inc.", "equity", "USD", "เทคโนโลยี", "สหรัฐฯ", "Example Chip Inc.", null, "US", 90, 118, 141, 186, -0.08],
  ["US-ETF", "Example World ETF", "etf", "USD", "กระจายหลายกลุ่ม", "ทั่วโลก", null, null, "US", 160, 102, 109.5, 118.2, -0.03],
  ["US-HEALTH", "Example Health Co.", "equity", "USD", "สุขภาพ", "สหรัฐฯ", null, null, "US", 110, 84, 79, 71.4, 0.05],
];
const DAY_MS = 86400000, span = (Date.parse(DAY) - Date.parse(START)) / DAY_MS;
const dates = [START];
for (let d = Date.parse("2026-07-03"); d <= Date.parse(DAY); d += 7 * DAY_MS) dates.push(new Date(d).toISOString().slice(0, 10));
const at = (date, first, last, swing, places) => {
  const t = (Date.parse(date) - Date.parse(START)) / DAY_MS / span;
  return (first * (last / first) ** t * (1 + swing * Math.sin(Math.PI * 3 * t))).toFixed(places);
};
const opening = (account, date, money) => ({ type: "snapshot", date, source, accountId: account, cash: money,
  positions: instruments.filter(i => i[8] === account).map(i => ({ instrumentId: i[0], quantity: String(i[9]), cost: String(Math.round(i[9] * i[10] * (i[2] === "bond" ? 0.01 : 1))) })) });
const trade = (date, accountId, instrumentId, side, quantity, price, fee, settleDate) => ({ type: "trade", date, source, accountId, instrumentId, side, quantity, price, fee, tax: "0", settleDate });
const money = (date, accountId, currency, kind, amount, more) => ({ type: "cash", date, source, accountId, currency, kind, amount, ...more });

const entries = [
  { type: "portfolio", label: "พอร์ตตัวอย่าง", baseCurrency: "THB", mode: "DEMO", legacyCapitalBase: "2500000" },
  { type: "account", accountId: "TH", label: "บัญชีไทย" }, { type: "account", accountId: "US", label: "บัญชีต่างประเทศ" },
  ...instruments.map(([instrumentId, name, assetType, currency, sector, country, issuer, exposureCurrency]) => ({ type: "instrument", instrumentId, name, assetType, currency, sector, country,
    ...(issuer ? { issuer } : {}), ...(exposureCurrency ? { exposureCurrency } : {}), ...(assetType === "bond" ? { multiplier: "0.01" } : {}) })),
  opening("TH", START, [cash("THB", "420000", "150000", null)]), opening("US", START, [cash("USD", "6200", "0", null)]),
  ...dates.flatMap(date => [{ type: "fx_rate", date, source, base: "USD", quote: "THB", rate: at(date, 33.1, 32.4, 0.012, 4) },
    ...instruments.map(i => ({ type: "mark", date, source, instrumentId: i[0], price: at(date, i[11], i[12], i[13], 2) }))]),
  trade("2026-07-14", "TH", "DR-CHIP", "buy", "12000", "6.85", "129.03", "2026-07-16"),
  money("2026-08-07", "TH", "THB", "deposit", "200000"),
  trade("2026-08-11", "TH", "TH-BANK", "buy", "900", "157.5", "222.57", "2026-08-13"),
  money("2026-08-26", "TH", "THB", "dividend", "14700", { instrumentId: "TH-ENERGY" }),
  trade("2026-09-09", "US", "US-HEALTH", "sell", "40", "78.2", "4.5", "2026-09-10"),
  trade("2026-09-15", "US", "US-ETF", "buy", "45", "114.1", "4.5", "2026-09-16"),
  money("2026-09-30", "TH", "THB", "interest", "9500", { instrumentId: "TH-BOND" }),
  money("2026-10-05", "TH", "THB", "repay", "100000"),
  money("2026-10-05", "TH", "THB", "fee", "1640"),
  trade("2026-11-10", "TH", "TH-ENERGY", "sell", "3000", "35.25", "166.01", "2026-11-12"),
  money("2026-11-20", "US", "USD", "dividend", "61.5", { instrumentId: "US-ETF" }),
  trade("2026-12-16", "TH", "TH-BANK", "buy", "300", "171", "80.54", "2026-12-21"),
];
const log = propose([], entries, DAY).added, STATEMENT = "2026-12-17", now = view(log, STATEMENT);
// A closing statement that agrees with the ledger, as a reconciled month would.
const closing = [["TH", "THB", "380000"], ["US", "USD", "0"]].map(([accountId, currency, line]) => {
  const c = now.cash.find(x => x.accountId === accountId);
  return { type: "snapshot", date: STATEMENT, source, accountId, cash: [cash(currency, c.settled, c.liability, line, c.payable, c.receivable)],
    positions: now.positions.filter(p => p.accounts.includes(accountId)).map(p => ({ instrumentId: p.instrumentId, quantity: p.quantity, cost: p.cost })) };
});
export const demoLog = [...log, ...propose(log, closing, DAY).added];
