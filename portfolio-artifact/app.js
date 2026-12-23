import { Decimal } from "./decimal.mjs";
import { performance as measure, propose, view, METHOD } from "./engine.js";
import { demoLog, DAY } from "./demo.js";

const $ = id => document.getElementById(id);
const esc = v => String(v ?? "").replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const UNKNOWN = "ไม่ทราบ";
const num = (v, places = 0) => { if (v == null) return UNKNOWN; const [a, b] = new Decimal(v).toFixed(places).split("."); return a.replace(/\B(?=(\d{3})+$)/g, ",") + (b ? `.${b}` : ""); };
const plain = v => v == null ? UNKNOWN : num(v, new Decimal(v).decimalPlaces());
const signed = (v, places = 0) => v == null ? UNKNOWN : `${new Decimal(v).gt(0) ? "+" : ""}${num(v, places)}`;
const pct = (v, places = 1, sign = false) => v == null ? UNKNOWN : `${sign && new Decimal(v).gt(0) ? "+" : ""}${new Decimal(v).times(100).toFixed(places)}%`;
const tone = v => v == null || new Decimal(v).isZero() ? "" : new Decimal(v).gt(0) ? "up" : "down";
const date = d => new Date(`${d}T00:00:00Z`).toLocaleDateString("th-TH-u-ca-gregory", { day: "numeric", month: "short", year: "2-digit", timeZone: "UTC" });
const cur = () => now.baseCurrency === "THB" ? "บาท" : now.baseCurrency;
const DAY_MS = 86400000;

const PAGES = { overview: "ภาพรวม", holdings: "สินทรัพย์", activity: "รายการ", performance: "ผลตอบแทน", record: "บันทึกรายการ", health: "ตรวจข้อมูล" };
const KIND = { deposit: "ฝากเงิน", withdrawal: "ถอนเงิน", dividend: "เงินปันผล", interest: "ดอกเบี้ยรับ", fee: "ค่าธรรมเนียมหรือดอกเบี้ยจ่าย", tax: "ภาษี", borrow: "กู้เงิน", repay: "ชำระหนี้" };
const TYPE = { trade: "ซื้อขาย", cash: "เงินสด", transfer: "โอนระหว่างบัญชี", mark: "ราคา", fx_rate: "อัตราแลกเปลี่ยน", snapshot: "ยอดตาม statement", void: "ยกเลิกรายการ", fx: "แลกเงิน", split: "แตกหุ้น" };
const ISSUE = { missing_price: "ไม่มีราคา", missing_fx: "ไม่มีอัตราแลกเปลี่ยน", missing_cost: "ไม่ทราบต้นทุน", missing_baseline: "บัญชียังไม่มียอดตั้งต้น", missing_settled: "ไม่ทราบเงินสด", missing_receivable: "ไม่ทราบยอดรอรับ",
  missing_payable: "ไม่ทราบยอดรอจ่าย", missing_liability: "ไม่ทราบหนี้สิน", stale_price: "ราคาเก่ากว่า 7 วัน", stale_fx: "อัตราแลกเปลี่ยนเก่ากว่า 7 วัน", snapshot_difference: "ยอดไม่ตรงกับ statement",
  entry_without_baseline: "รายการของบัญชีที่ไม่มียอดตั้งต้น", entry_inside_baseline: "รายการนี้รวมอยู่ในยอดตั้งต้นแล้ว", settlement_not_in_snapshot: "ยอดรอชำระไม่ตรงกับ statement", identical_entry_exists: "มีรายการหน้าตาเหมือนกันอยู่แล้ว โปรดตรวจว่าไม่ได้บันทึกซ้ำ",
  sell_exceeds_holding: "จำนวนขายมากกว่าที่ถืออยู่ ณ วันนั้น", future_date: "วันที่อยู่ในอนาคต", settlement_before_trade: "วันชำระราคาอยู่ก่อนวันซื้อขาย", transfer_to_same_account: "บัญชีต้นทางและปลายทางเป็นบัญชีเดียวกัน",
  incomplete_valuation: "มูลค่าไม่ครบ ณ วันที่", stale_valuation: "ราคาไม่สดพอ ณ วันที่", unexplained_difference_in_period: "มียอดที่อธิบายไม่ได้ในช่วงนี้", baseline_inside_period: "บัญชีเริ่มมียอดตั้งต้นหลังวันเริ่มช่วง", non_positive_start_value: "มูลค่าเริ่มต้นไม่เป็นบวก",
  invalid_period: "ยังไม่มีช่วงเวลาให้วัด เพราะยอดตั้งต้นเป็นวันเดียวกับวันนี้", missing_flow_fx: "ไม่มีอัตราแลกเปลี่ยนในวันที่ฝากหรือถอนเงิน", snapshot_exists_for_date: "มียอดของบัญชีนี้ในวันเดียวกันแล้ว", already_voided: "รายการนี้ถูกยกเลิกไปแล้ว", cannot_void: "ยกเลิกรายการนี้ไม่ได้",
  already_recorded: "รายการนี้บันทึกไว้แล้ว", unknown_account: "ไม่พบบัญชีนี้", unknown_instrument: "ไม่พบหลักทรัพย์นี้", same_currency: "สกุลเงินต้นทางและปลายทางเหมือนกัน", source_does_not_match_mode: "ชนิดที่มาไม่ตรงกับชนิดพอร์ต",
  revision_conflict: "มีรายการใหม่เข้ามาก่อน กดดูผลก่อนและหลังอีกครั้ง", real_portfolio_not_enabled: "เซิร์ฟเวอร์ยังไม่เปิดให้บันทึกพอร์ตจริง", portfolio_unavailable: "ระบบพอร์ตบนเซิร์ฟเวอร์ขัดข้อง" };
const SERVER = "IOS Portfolio", SEED = "demo";
const NOT_CONNECTED = `ยังไม่ได้เชื่อม ${SERVER} กับ Claude ตรวจได้ที่ Settings แล้วเลือก Connectors`, NOT_ALLOWED = `ยังไม่ได้อนุญาตให้หน้านี้ใช้ ${SERVER} กดลองใหม่แล้วเลือกอนุญาต`;
const LINK = { needs_reauth: `การเข้าสู่ระบบ ${SERVER} หมดอายุ เชื่อมใหม่ที่ Settings แล้วเลือก Connectors`, server_not_connected: NOT_CONNECTED, server_not_found: NOT_CONNECTED, selection_required: `มี connector ชื่อ ${SERVER} มากกว่าหนึ่งตัว เลือกตัวที่จะใช้ก่อน`,
  not_in_manifest: NOT_ALLOWED, approval_required: NOT_ALLOWED, consent_required: NOT_ALLOWED, not_granted: NOT_ALLOWED, blocked_by_policy: `หน้านี้ใช้ ${SERVER} ไม่ได้สำหรับบัญชีนี้`,
  unavailable: "มุมมองนี้ใช้ connector ไม่ได้ เปิดหน้านี้ใน claude.ai", capability_disabled: "มุมมองนี้ใช้ connector ไม่ได้ เปิดหน้านี้ใน claude.ai", server_unavailable: "เซิร์ฟเวอร์ไม่ตอบ ลองใหม่อีกครั้ง", response_too_large: "ข้อมูลใหญ่เกินกว่าที่หน้านี้รับได้" };
const GROUP = { issuer: "ผู้ออก", sector: "กลุ่มธุรกิจ", country: "ประเทศ", currency: "สกุลเงินเศรษฐกิจ", assetType: "ประเภทสินทรัพย์" };
const ASSET = { equity: "หุ้น", etf: "ETF", dr: "DR", adr: "ADR", fund: "กองทุน", bond: "ตราสารหนี้", structured: "Structured Product", other: "อื่น ๆ", unclassified: "ยังไม่จัดกลุ่ม" };
const issue = i => `${ISSUE[i.code] ?? i.code}${[i.instrumentId, i.accountId, i.currency, i.date && date(i.date), i.detail].filter(Boolean).map(x => ` · ${x}`).join("")}`;

// Entries tried on this page. They live in this browser only and never reach a ledger.
const KEY = "ios-portfolio-demo-v1";
const load = () => { try { return JSON.parse(localStorage.getItem(KEY)) ?? []; } catch { return []; } };
const keep = list => { try { localStorage.setItem(KEY, JSON.stringify(list)); } catch { /* The trial still works until reload. */ } };
let tried = load(), log = demoLog, now, day = DAY, state = { server: false, portfolio: null, group: "issuer", period: "all", filter: "all", draft: {}, preview: false }, saved = "";
const rebuild = () => {
  log = demoLog; day = DAY;
  try { if (tried.length) log = [...demoLog, ...propose(demoLog, tried, day).added]; } catch { tried = []; keep(tried); }
  now = view(log, day);
};

// The canonical ledger, reached through the viewer's own connector. Nothing read from it is stored here.
// link: { status: "loading" | "ready" | "failed", error, list, returns }
let link = null, prepared = null, mcp;
async function call(tool, input = {}) {
  mcp ??= await window.claude?.use?.("mcp") ?? undefined;
  if (!mcp) throw { code: "unavailable" };
  try { return (await mcp.callTool(SERVER, tool, input)).payload; }
  catch (e) {
    if (e.code === "tool_error") try { const { error } = JSON.parse(e.result.content[0].text); if (error) throw { code: e.code, issue: error }; } catch (x) { if (x.issue) throw x; }
    throw e;
  }
}
const reason = e => e.issue ? issue(e.issue) : e.code === "held_export" && e.message ? e.message : LINK[e.code] ?? `เรียกเซิร์ฟเวอร์ไม่สำเร็จ (${e.code ?? "unknown"})`;
async function connect() {
  const mine = link = { status: "loading", returns: {} };
  prepared = null; draw();
  try {
    const { portfolios } = await call("portfolio_list"), id = (portfolios.find(p => p.portfolioId === state.portfolio) ?? portfolios.find(p => p.portfolioId === SEED) ?? portfolios[0])?.portfolioId;
    const entries = [], asOf = new Date().toISOString().slice(0, 10);
    if (id) for (let after = 0; after != null;) { const r = await call("portfolio_entries", { portfolioId: id, afterSeq: after, limit: 500 }); entries.push(...r.entries); after = r.nextAfterSeq; }
    const seen = id && await call("portfolio_view", { portfolioId: id, asOf });
    if (link !== mine) return;
    if (id) { log = entries; now = seen; day = asOf; }
    state.portfolio = id ?? null;
    Object.assign(mine, { status: "ready", list: portfolios });
  } catch (e) { if (link !== mine) return; Object.assign(mine, { status: "failed", error: reason(e) }); }
  draw();
}
/** Days since the latest opening balance: the longest period a return can cover. */
const since = () => { const first = now.accounts.map(a => a.baseline).filter(Boolean).sort().at(-1); return first ? (Date.parse(day) - Date.parse(first)) / DAY_MS : 0; };
/** Return over the last days; on the server, null until it arrives. */
function returns(days) {
  const from = new Date(Date.parse(day) - days * DAY_MS).toISOString().slice(0, 10);
  if (!state.server) return measure(log, from, day);
  const { returns: known } = link;
  if (!(from in known)) {
    known[from] = null;
    call("portfolio_performance", { portfolioId: state.portfolio, from, to: day }).then(r => r, e => ({ error: reason(e) })).then(r => { known[from] = r; if (link?.returns === known && ["overview", "performance"].includes(page())) draw(); });
  }
  return known[from];
}
/** Record a prepared operation. An unclear answer is settled by asking the ledger, never by assuming. */
async function commit(op) {
  if (op.receipt) return op.receipt;
  try { return await call("portfolio_commit", { operationId: op.operationId, payloadHash: op.payloadHash, expectedRevision: op.expectedRevision }); }
  catch (e) {
    if (e.issue) throw e;
    const check = await call("portfolio_operation", { operationId: op.operationId }).catch(() => null);
    if (check?.receipt) return check.receipt;
    throw { code: "unclear", text: check ? "ยังไม่ได้บันทึก กดบันทึกอีกครั้งได้ ระบบกันรายการซ้ำ" : "ยังไม่ทราบว่าบันทึกสำเร็จหรือไม่ กดบันทึกอีกครั้งเพื่อตรวจ ระบบกันรายการซ้ำ" };
  }
}
const send = (portfolioId, idempotencyKey, entries) => call("portfolio_prepare", { portfolioId, idempotencyKey, entries });
const done = r => `บันทึกบนเซิร์ฟเวอร์แล้ว ${r.recorded} รายการ ลำดับล่าสุด ${r.revisionAfter} เลขยืนยัน ${r.operationId.slice(0, 8)}`;
const instrument = id => log.find(l => l.entry.type === "instrument" && l.entry.instrumentId === id)?.entry;
const accounts = () => now.accounts.map(a => [a.accountId, a.label]);
const accountName = id => now.accounts.find(a => a.accountId === id)?.label ?? id;
const figs = list => `<dl class="figs">${list.map(([k, v, note, cls]) => `<div><dt>${k}</dt><dd class="${cls ?? ""}">${v}</dd>${note ? `<small>${note}</small>` : ""}</div>`).join("")}</dl>`;

function overview() {
  const p = returns(since()), t = now.totals, top = now.exposure.issuer[0];
  return `<section><h2>${!p ? "กำลังคำนวณผลตอบแทน" : p.twr == null ? "ยังวัดผลตอบแทนไม่ได้" : `ผลตอบแทน ${pct(p.twr, 1, true)} ตั้งแต่ ${date(p.from)}`}</h2>
    <p class="soft">มูลค่าสุทธิ (NAV) เป็น${cur()} ณ ${date(day)} ผลตอบแทนตัดผลของเงินฝากถอนออกแล้ว</p></section>
  ${figs([["มูลค่าสุทธิ", num(t.nav), "สินทรัพย์ + เงินสด − หนี้สิน"], ["หลักทรัพย์", num(t.knownSecurities)], ["เงินสดสุทธิ", num(t.knownNetCash), "หักหนี้และยอดรอจ่ายแล้ว"],
    ["กำไรที่ยังไม่ขาย", signed(t.unrealized), "เทียบต้นทุนเฉลี่ย", tone(t.unrealized)]])}
  <div class="chart" id="chart"></div>
  <div class="two"><section><h3>สัดส่วนต่อมูลค่าสุทธิ</h3><label for="group">แบ่งตาม<select id="group">${Object.entries(GROUP).map(([k, v]) => `<option value="${k}"${k === state.group ? " selected" : ""}>${v}</option>`).join("")}</select></label><div id="bars" class="bars" style="margin-top:16px">${bars()}</div></section>
  <section><h3>เรื่องที่ควรดู</h3><ul>${watch(top).map(x => `<li>${x}</li>`).join("")}</ul></section></div>`;
}
function watch(top) {
  const list = [], q = now.quality, dr = now.positions.filter(p => p.issuer && now.positions.filter(x => x.issuer === p.issuer).length > 1);
  if (top) list.push(`${esc(top.key)} เป็นผู้ออกที่ถือมากที่สุด ${pct(top.weight)}${dr.length && dr[0].issuer === top.key ? ` โดยรวม ${dr.map(p => esc(p.instrumentId)).join(" และ ")} เข้าด้วยกัน` : ""}`);
  const usd = now.exposure.currency.find(c => c.key === "USD");
  if (usd) list.push(`หลักทรัพย์ที่ผูกกับดอลลาร์รวม DR คิดเป็น ${pct(usd.weight)} ของมูลค่าสุทธิ`);
  const worst = now.positions.filter(p => p.unrealizedPct).sort((a, b) => new Decimal(a.unrealizedPct).cmp(b.unrealizedPct))[0];
  if (worst && new Decimal(worst.unrealizedPct).lt(0)) list.push(`${esc(worst.name)} ต่ำกว่าต้นทุน ${pct(new Decimal(worst.unrealizedPct).abs())}`);
  const n = q.missing.length + q.stale.length + q.openDifferences.length;
  list.push(n ? `มีข้อมูลที่ต้องตรวจ ${n} จุด <a href="#health">ดูรายละเอียด</a>` : "ข้อมูลครบและยอดตรงกับ statement ล่าสุด");
  return list;
}
const bars = () => { const rows = now.exposure[state.group], max = Math.max(...rows.map(r => +r.value), 1);
  return rows.map(r => `<div><div class="row"><span>${esc(state.group === "assetType" ? ASSET[r.key] ?? r.key : r.key === "unclassified" ? ASSET.unclassified : r.key)}</span><span>${pct(r.weight)}</span></div><i style="width:${Math.max(0, +r.value / max * 100)}%"></i></div>`).join("") || `<p class="soft">ไม่มีหลักทรัพย์ที่มีราคา</p>`; };

function holdings() {
  return `<section><h2>ถือหลักทรัพย์ ${now.positions.length} รายการ</h2><p class="soft">มูลค่าและน้ำหนักเป็น${cur()} ราคาและต้นทุนเป็นสกุลของหลักทรัพย์</p></section>
  <div class="scroll" tabindex="0" aria-label="ตารางหลักทรัพย์"><table><thead><tr><th>หลักทรัพย์</th><th>มูลค่า</th><th>น้ำหนัก</th><th>กำไรขาดทุน</th><th>จำนวน</th><th>ต้นทุนเฉลี่ย</th><th>ราคา</th><th class="l">บัญชี</th></tr></thead><tbody>
  ${now.positions.map(p => `<tr><td>${esc(p.name)}<small>${esc(p.instrumentId)} · ${ASSET[p.assetType]}</small></td><td>${num(p.baseValue)}</td><td>${pct(p.weight)}</td><td class="${tone(p.unrealized)}">${pct(p.unrealizedPct, 1, true)}<small>${signed(p.unrealized)} ${esc(p.currency)}</small></td>
    <td>${plain(p.quantity)}</td><td>${num(p.averageCost, 2)}</td><td>${p.mark ? plain(p.mark.price) : UNKNOWN}<small>${p.mark ? date(p.mark.date) : ""}</small></td><td class="l">${p.accounts.map(a => esc(accountName(a))).join(", ")}</td></tr>`).join("")}</tbody></table></div>
  <section><h3>เงินสดและหนี้สิน</h3><div class="scroll" tabindex="0" aria-label="ตารางเงินสด"><table><thead><tr><th>บัญชี</th><th>เงินสด</th><th>รอรับ</th><th>รอจ่าย</th><th>หนี้สิน</th><th>สุทธิ</th><th>วงเงินคงเหลือ</th></tr></thead><tbody>
  ${now.cash.map(c => `<tr><td>${esc(accountName(c.accountId))}<small>${esc(c.currency)}</small></td>${["settled", "receivable", "payable", "liability", "net", "lineAvailable"].map(f => `<td>${num(c[f], 2)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>
  <p class="soft small" style="margin-top:10px">วงเงินคงเหลือเป็นข้อมูลประกอบ ไม่นับเป็นเงินสดหรือมูลค่าสุทธิ</p></section>`;
}

function describe(e) {
  const cur = id => instrument(id)?.currency ?? "";
  if (e.type === "trade") return [`${e.side === "buy" ? "ซื้อ" : "ขาย"} ${instrument(e.instrumentId)?.name ?? e.instrumentId}`, `${plain(e.quantity)} × ${plain(e.price)} ${cur(e.instrumentId)} ค่าธรรมเนียม ${plain(e.fee)} ชำระ ${date(e.settleDate)}`];
  if (e.type === "cash") return [KIND[e.kind], `${plain(e.amount)} ${e.currency}${e.instrumentId ? ` จาก ${instrument(e.instrumentId)?.name ?? e.instrumentId}` : ""}`];
  if (e.type === "transfer") return [`โอนไป ${accountName(e.toAccountId)}`, `${plain(e.amount)} ${e.currency}`];
  if (e.type === "mark") return [`ราคา ${instrument(e.instrumentId)?.name ?? e.instrumentId}`, `${plain(e.price)} ${cur(e.instrumentId)}`];
  if (e.type === "fx_rate") return [`${e.base}/${e.quote}`, plain(e.rate)];
  if (e.type === "snapshot") return ["ยอดตาม statement", `${e.positions.length} หลักทรัพย์ ${e.cash.length} สกุลเงิน`];
  if (e.type === "void") return [`ยกเลิกรายการที่ ${e.seq}`, e.reason];
  return [TYPE[e.type] ?? e.type, ""];
}
function activity() {
  const voided = new Map(log.flatMap(l => l.entry.type === "void" ? [[l.entry.seq, l.entry.reason]] : []));
  const shown = log.filter(l => state.filter === "all" ? !["portfolio", "account", "instrument", "mark", "fx_rate"].includes(l.entry.type) : l.entry.type === state.filter)
    .sort((a, b) => (b.entry.date ?? day).localeCompare(a.entry.date ?? day) || b.seq - a.seq);
  return `<section><h2>รายการทั้งหมด</h2><p class="soft">รายการที่บันทึกแล้วแก้หรือลบไม่ได้ การแก้ไขทำโดยยกเลิกรายการเดิมแล้วบันทึกใหม่ ประวัติเดิมจึงยังอยู่</p></section>
  <div class="act"><label for="filter">แสดง<select id="filter">${[["all", "รายการเคลื่อนไหว"], ["trade", TYPE.trade], ["cash", TYPE.cash], ["transfer", TYPE.transfer], ["snapshot", TYPE.snapshot], ["mark", TYPE.mark], ["fx_rate", TYPE.fx_rate], ["void", TYPE.void]].map(([k, v]) => `<option value="${k}"${k === state.filter ? " selected" : ""}>${v}</option>`).join("")}</select></label>
  <button id="copy">คัดลอกข้อมูลทั้งหมด (JSON)</button><span id="copied" class="small" role="status"></span></div>
  <div class="scroll" tabindex="0" aria-label="ตารางรายการ"><table><thead><tr><th>วันที่</th><th class="l">รายการ</th><th class="l">บัญชี</th><th>เลขที่</th><th></th></tr></thead><tbody>
  ${shown.map(({ seq, entry: e }) => { const [a, b] = describe(e), mine = !state.server && seq > demoLog.length; return `<tr class="${voided.has(seq) ? "void" : ""}"><td>${e.date ? date(e.date) : ""}</td><td class="l">${esc(a)}<small>${esc(b)}</small></td><td class="l">${e.accountId ? esc(accountName(e.accountId)) : ""}</td><td>${seq}</td>
    <td>${voided.has(seq) ? "ยกเลิกแล้ว" : e.type === "trade" || e.type === "cash" || e.type === "transfer" ? `<button class="link" data-void="${seq}">ยกเลิก</button>` : ""}${mine ? "<small>เพิ่มเอง</small>" : ""}</td></tr>`; }).join("") || `<tr><td colspan="5">ไม่มีรายการประเภทนี้</td></tr>`}</tbody></table></div>`;
}

function performancePage() {
  const p = returns(state.period === "all" ? since() : +state.period);
  const period = `<div class="act"><label for="period">ช่วงเวลา<select id="period">${[["30", "30 วัน"], ["90", "90 วัน"], ["all", "ตั้งแต่เริ่มต้น"]].map(([k, v]) => `<option value="${k}"${k === state.period ? " selected" : ""}>${v}</option>`).join("")}</select></label></div>`;
  if (!p || p.error) return `<section><h2>${p ? "คำนวณผลตอบแทนไม่ได้" : "กำลังคำนวณผลตอบแทน"}</h2>${p ? `<p class="err">${esc(p.error)}</p>` : ""}</section>${period}`;
  return `<section><h2>${p.twr == null ? "ยังวัดผลตอบแทนช่วงนี้ไม่ได้" : `${pct(p.twr, 2, true)} ใน ${(Date.parse(p.to) - Date.parse(p.from)) / DAY_MS} วัน`}</h2><p class="soft">ผลตอบแทนแบบถ่วงเวลา (TWR) ตั้งแต่ ${date(p.from)} ถึง ${date(p.to)}</p></section>
  ${period}
  ${p.reasons.length ? `<section class="panel"><h3>สาเหตุที่ยังวัดไม่ได้</h3><ul>${p.reasons.slice(0, 8).map(r => `<li>${esc(issue(r))}</li>`).join("")}</ul></section>` : ""}
  ${figs([["กำไรจากการลงทุน", signed(p.investmentPnl), "ไม่รวมเงินฝากถอน", tone(p.investmentPnl)], ["เงินฝากถอนสุทธิ", signed(p.netExternalFlow)], ["มูลค่าต้นช่วง", num(p.startNav)], ["XIRR ต่อปี", pct(p.xirr.value, 2, true), "ถ่วงน้ำหนักเงิน คิดเป็นอัตราต่อปี จึงผันผวนมากในช่วงสั้น"]])}
  <div class="chart" id="chart"></div>
  <section><h3>จุดที่ใช้คำนวณ TWR</h3><div class="scroll"><table><thead><tr><th>วันที่</th><th>มูลค่าสุทธิ</th><th>เงินเข้าออก</th></tr></thead><tbody>${p.points.map(x => `<tr><td>${date(x.date)}</td><td>${num(x.nav)}</td><td>${signed(x.flow)}</td></tr>`).join("")}</tbody></table></div></section>
  <section class="panel"><h3>ตัวชี้วัดเดิม: Market Value + Line Available − ทุนฐาน</h3><p>${now.legacyNetProfit?.value != null ? `<b>${signed(now.legacyNetProfit.value)}</b> จากทุนฐาน ${num(now.legacyNetProfit.capitalBase)}` : "คำนวณไม่ได้ เพราะวงเงินคงเหลือใน statement ล่าสุดเก่ากว่ารายการล่าสุด หรือไม่มีข้อมูล"}</p><p class="soft small">แสดงแยกจาก NAV และกำไรขาดทุนมาตรฐาน เพราะรวมวงเงินซึ่งไม่ใช่สินทรัพย์ของพอร์ต</p></section>`;
}

const currencies = () => [...new Set([now.baseCurrency, ...now.cash.map(c => c.currency), ...log.flatMap(l => l.entry.type === "instrument" ? [l.entry.currency] : [])])];
const defaults = () => ({ form: "trade", date: day, account: accounts()[0]?.[0], to: accounts().at(-1)?.[0], side: "buy", instrument: log.find(l => l.entry.type === "instrument")?.entry.instrumentId, quantity: "", price: "", fee: "0", tax: "0", settle: day, kind: "deposit", amount: "", currency: now.baseCurrency });
const FORM = { trade: ["account", "side", "instrument", "quantity", "price", "fee", "tax", "date", "settle"], cash: ["account", "kind", "amount", "currency", "date"], transfer: ["account", "to", "amount", "currency", "date"], mark: ["instrument", "price", "date"] };
const field = {
  account: ["บัญชี", () => accounts()], to: ["โอนไปบัญชี", () => accounts()], side: ["ประเภท", () => [["buy", "ซื้อ"], ["sell", "ขาย"]]], kind: ["ประเภท", () => Object.entries(KIND)], currency: ["สกุลเงิน", () => currencies().map(c => [c, c])],
  instrument: ["หลักทรัพย์", () => log.filter(l => l.entry.type === "instrument").map(l => [l.entry.instrumentId, `${l.entry.name} (${l.entry.currency})`])],
  quantity: ["จำนวน"], price: ["ราคาต่อหน่วย"], fee: ["ค่าธรรมเนียม"], tax: ["ภาษี"], amount: ["จำนวนเงิน"], date: ["วันที่", "date"], settle: ["วันชำระราคา", "date"] };
const draft = () => ({ ...defaults(), ...state.draft });
function entryOf(d) {
  const clean = k => { const v = String(d[k]).replace(/,/g, "").trim(); if (!/^\d{1,18}(\.\d{1,12})?$/.test(v) || (!["fee", "tax"].includes(k) && !/[1-9]/.test(v))) throw Error(`กรอก${field[k][0]}เป็นตัวเลข${["fee", "tax"].includes(k) ? "ตั้งแต่ 0" : "มากกว่า 0"}`); return v; };
  if (!d.date) throw Error("เลือกวันที่");
  const base = { type: d.form, date: d.date, source: { kind: now.mode === "REAL" ? "owner_declared" : "synthetic" } };
  if (d.form === "trade") { if (!d.settle) throw Error("เลือกวันชำระราคา"); return { ...base, accountId: d.account, instrumentId: d.instrument, side: d.side, quantity: clean("quantity"), price: clean("price"), fee: clean("fee"), tax: clean("tax"), settleDate: d.settle }; }
  if (d.form === "cash") return { ...base, accountId: d.account, currency: d.currency, kind: d.kind, amount: clean("amount") };
  if (d.form === "transfer") return { ...base, accountId: d.account, toAccountId: d.to, currency: d.currency, amount: clean("amount") };
  return { ...base, instrumentId: d.instrument, price: clean("price") };
}
function preview() {
  if (!state.preview) return "";
  let entry, result, after;
  try {
    entry = entryOf(draft());
    if (!state.server) { result = propose(log, [entry], day); after = view([...log, ...result.added], day); }
    else if (!prepared) return `<p class="soft" role="status">กำลังให้เซิร์ฟเวอร์ตรวจรายการ…</p>`;
    else if (prepared.error) return `<section class="panel"><h3>ยังบันทึกไม่ได้</h3><p class="err">${esc(prepared.error)}</p></section>`;
    else { result = prepared; after = prepared.after; }
  }
  catch (e) { return `<section class="panel"><h3>ยังบันทึกไม่ได้</h3><p class="err">${esc(e.issue ? `${ISSUE[e.issue.code] ?? e.issue.code}${e.issue.code === "sell_exceeds_holding" ? ` (${e.issue.detail.replace("held", "ถือ").replace("sold", "ขาย")})` : ""}` : e.message)}</p></section>`; }
  const [a, b] = describe(entry), rows = [["มูลค่าสุทธิ", now.totals.nav, after.totals.nav], ["หลักทรัพย์", now.totals.knownSecurities, after.totals.knownSecurities], ["เงินสดสุทธิ", now.totals.knownNetCash, after.totals.knownNetCash], ["กำไรที่ขายแล้ว", now.totals.realizedSinceBaseline, after.totals.realizedSinceBaseline]];
  const q = id => v => v.positions.find(p => p.instrumentId === id)?.quantity ?? "0";
  if (entry.type === "trade") rows.push([`จำนวน ${esc(instrument(entry.instrumentId).name)}`, q(entry.instrumentId)(now), q(entry.instrumentId)(after)]);
  // A statement already covers anything dated on or before it.
  const inside = entry.type !== "mark" && now.accounts.some(x => (x.accountId === entry.accountId || x.accountId === entry.toAccountId) && x.lastSnapshot >= entry.date);
  return `<section class="panel"><h3>ผลก่อนและหลัง</h3><p>${esc(a)} · ${esc(b)} · ${date(entry.date)}</p><div class="scroll"><table><thead><tr><th></th><th>ก่อน</th><th>หลัง</th><th>เปลี่ยน</th></tr></thead><tbody>${rows.map(([k, x, y]) => `<tr><td>${k}</td><td>${num(x, 2)}</td><td>${num(y, 2)}</td><td>${x == null || y == null ? UNKNOWN : signed(new Decimal(y).minus(x), 2)}</td></tr>`).join("")}</tbody></table></div>
  ${inside ? `<p class="err">รายการนี้ลงวันที่ไม่เกิน statement ล่าสุด ยอดปัจจุบันจึงไม่เปลี่ยน ถ้า statement ไม่ตรง ระบบจะแสดงส่วนต่างในหน้าตรวจข้อมูล</p>` : ""}${result.warnings.map(w => `<p class="err">${esc(issue(w))}</p>`).join("")}
  <div class="act"><button class="main" id="confirm"${prepared?.busy ? " disabled" : ""}>${!state.server ? "เพิ่มในข้อมูลตัวอย่าง" : prepared.busy ? "กำลังบันทึก…" : "บันทึกลงเซิร์ฟเวอร์"}</button><span class="small soft">${state.server ? `บันทึกลงพอร์ต ${esc(now.label)} แก้ทีหลังได้ด้วยการยกเลิกรายการ` : "เก็บในเบราว์เซอร์นี้เท่านั้น ไม่ได้บันทึกลงเซิร์ฟเวอร์"}</span></div>${prepared?.problem ? `<p class="err" role="status">${esc(prepared.problem)}</p>` : ""}</section>`;
}
function record() {
  const d = draft();
  return `<section><h2>${state.server ? "บันทึกรายการ" : "ลองบันทึกรายการ"}</h2><p class="soft">ดูผลก่อนยืนยันทุกครั้ง หน้านี้ไม่ส่งคำสั่งซื้อขายและไม่เคลื่อนย้ายเงิน</p></section>
  <form id="form"><label class="wide" for="f-form">ชนิดรายการ<select id="f-form">${Object.keys(FORM).map(k => `<option value="${k}"${k === d.form ? " selected" : ""}>${TYPE[k]}</option>`).join("")}</select></label>
  ${FORM[d.form].map(k => { const [label, kind] = field[k]; return `<label for="f-${k}">${label}${typeof kind === "function" ? `<select id="f-${k}">${kind().map(([v, t]) => `<option value="${esc(v)}"${v === d[k] ? " selected" : ""}>${esc(t)}</option>`).join("")}</select>`
    : kind === "date" ? `<input type="date" id="f-${k}" value="${esc(d[k])}"${k === "date" ? ` max="${day}"` : ""}>` : `<input id="f-${k}" inputmode="decimal" autocomplete="off" value="${esc(d[k])}">`}</label>`; }).join("")}
  <div class="wide act"><button type="submit" class="main">ดูผลก่อนและหลัง</button>${!state.server && tried.length ? `<button type="button" id="undo">ย้อนรายการล่าสุด</button><button type="button" id="reset">ล้าง ${tried.length} รายการที่เพิ่มเอง</button>` : ""}</div></form><div id="preview">${preview()}</div>`;
}

function health() {
  const q = now.quality, rows = [["ราคาและอัตราแลกเปลี่ยนครบ", q.missing.filter(m => /price|fx/.test(m.code))], ["ราคาไม่เก่ากว่า 7 วัน", q.stale], ["เงินสด หนี้สิน และต้นทุนครบ", q.missing.filter(m => !/price|fx/.test(m.code))],
    ["ยอดตรงกับ statement ล่าสุด", q.openDifferences], ["รายการนำไปคำนวณได้ทั้งหมด", q.issues]];
  const bad = rows.filter(r => r[1].length).length;
  return `<section><h2>${bad ? `มี ${bad} เรื่องที่ต้องตรวจ` : "ข้อมูลครบและยอดตรงกัน"}</h2><p class="soft">ข้อมูลที่ขาดจะแสดงว่าไม่ทราบ ไม่ถูกแทนด้วยศูนย์ ส่วนต่างจาก statement จะไม่ถูกแปลงเป็นรายการซื้อขาย</p></section>
  <ul class="checks">${rows.map(([k, list]) => `<li><span>${k}${list.map(i => `<small class="soft" style="display:block">${esc(issue(i))}</small>`).join("")}</span><b class="${list.length ? "down" : "up"}">${list.length ? `ต้องตรวจ ${list.length}` : "ผ่าน"}</b></li>`).join("")}</ul>
  <section><h3>บัญชี</h3><div class="scroll"><table><thead><tr><th>บัญชี</th><th>ยอดตั้งต้น</th><th>statement ล่าสุด</th></tr></thead><tbody>${now.accounts.map(a => `<tr><td>${esc(a.label)}</td><td>${a.baseline ? date(a.baseline) : UNKNOWN}</td><td>${a.lastSnapshot ? date(a.lastSnapshot) : UNKNOWN}</td></tr>`).join("")}</tbody></table></div></section>
  ${now.fx?.length ? `<section><h3>อัตราแลกเปลี่ยนที่ใช้</h3><div class="scroll"><table><thead><tr><th>สกุลเงิน</th><th>${esc(now.baseCurrency)} ต่อ 1 หน่วย</th><th>วันที่</th><th class="l">ที่มา</th></tr></thead><tbody>${now.fx.map(f => `<tr><td>${esc(f.currency)}</td><td>${num(f.rate, 4)}</td><td>${date(f.date)}</td><td class="l">${f.source === "ios_price_cache" ? "ฐานราคา IOS" : "บันทึกเอง"}</td></tr>`).join("")}</tbody></table></div></section>` : ""}`;
}
const offline = () => link.status === "loading" ? `<p role="status">กำลังอ่านข้อมูลจากเซิร์ฟเวอร์…</p>`
  : link.status === "failed" ? `<section><h2>ยังอ่านข้อมูลจากเซิร์ฟเวอร์ไม่ได้</h2><p class="err">${esc(link.error)}</p></section><div class="act"><button class="main" id="retry">ลองใหม่</button></div>`
  : `<section><h2>ยังไม่มีพอร์ตบนเซิร์ฟเวอร์</h2><p class="soft">เริ่มจากสร้างพอร์ตจำลองเพื่อลองบันทึกและอ่านกลับได้</p></section>`;
const seed = () => link.status === "ready" && !link.list.some(p => p.portfolioId === SEED) ? `<section class="panel"><h3>สร้างพอร์ตจำลองบนเซิร์ฟเวอร์</h3><p>คัดลอกข้อมูลตัวอย่าง ${demoLog.length} รายการไปเก็บบนเซิร์ฟเวอร์ ทุกรายการระบุว่าเป็นข้อมูลจำลอง และลบออกจากประวัติไม่ได้</p><div class="act"><button class="main" id="seed">สร้างพอร์ตจำลอง</button><span class="err" id="seeding" role="status"></span></div></section>` : "";

function chart() {
  const box = $("chart");
  if (!box) return;
  const p = returns(page() === "performance" && state.period !== "all" ? +state.period : since());
  if (!p || p.error) { box.innerHTML = `<p class="soft">${p ? esc(p.error) : "กำลังคำนวณ…"}</p>`; return; }
  const points = p.history.filter(h => h.nav != null).map(h => ({ ...h, t: Date.parse(h.date), y: +h.nav }));
  if (points.length < 2) { box.innerHTML = `<p class="soft">ข้อมูลไม่พอสำหรับวาดกราฟ</p>`; return; }
  const w = box.clientWidth, h = 300, L = 8, R = 8, T = 26, B = 28, lo = Math.min(...points.map(x => x.y)), hi = Math.max(...points.map(x => x.y)), pad = (hi - lo) * .12 || 1;
  const x = t => L + (t - points[0].t) / (points.at(-1).t - points[0].t) * (w - L - R), y = v => T + (hi + pad - v) / (hi - lo + 2 * pad) * (h - T - B);
  const raw = (hi - lo) / 4 || 1, mag = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 5, 10].map(k => k * mag).find(s => s >= raw), ticks = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) ticks.push(v);
  const flows = p.points.filter(f => +f.flow && f.nav != null);
  box.innerHTML = `<svg role="img" aria-label="มูลค่าสุทธิจาก ${num(points[0].y)} เป็น ${num(points.at(-1).y)} ${cur()}"><text x="${L}" y="12">มูลค่าสุทธิ ${cur()} (แกนไม่เริ่มที่ศูนย์)</text>
    ${ticks.map(v => `<line x1="${L}" x2="${w - R}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)"/><text x="${L}" y="${y(v) - 5}">${num(v)}</text>`).join("")}
    <path d="M${points.map(q => `${x(q.t).toFixed(1)} ${y(q.y).toFixed(1)}`).join("L")}" fill="none" stroke="var(--teal)" stroke-width="2.5" stroke-linejoin="round"/>
    ${flows.map(f => { const fx = x(Date.parse(f.date)), end = fx > w - 130; return `<circle cx="${fx}" cy="${y(+f.nav)}" r="5" fill="var(--claret)" stroke="var(--bg)" stroke-width="2"/><text x="${fx + (end ? -10 : 10)}" y="${y(+f.nav) + 20}" text-anchor="${end ? "end" : "start"}">${+f.flow > 0 ? "ฝาก" : "ถอน"} ${num(Math.abs(+f.flow))}</text>`; }).join("")}
    <text x="${L}" y="${h - 6}">${date(points[0].date)}</text><text x="${w - R}" y="${h - 6}" text-anchor="end">${date(points.at(-1).date)}</text>
    <g id="cross" hidden><line y1="${T}" y2="${h - B}" stroke="var(--ink)"/><circle r="5" fill="var(--teal)" stroke="var(--bg)" stroke-width="2"/></g></svg>`;
  const cross = box.querySelector("#cross"), tip = $("tip");
  cross.style.display = "none";
  box.onpointermove = e => {
    const px = e.clientX - box.getBoundingClientRect().left, near = points.reduce((a, b) => Math.abs(x(b.t) - px) < Math.abs(x(a.t) - px) ? b : a);
    cross.style.display = ""; cross.children[0].setAttribute("x1", x(near.t)); cross.children[0].setAttribute("x2", x(near.t)); cross.children[1].setAttribute("cx", x(near.t)); cross.children[1].setAttribute("cy", y(near.y));
    tip.hidden = false; tip.textContent = `${date(near.date)} · ${num(near.y)}${near.fresh ? "" : " (ราคาไม่สด)"}`;
    tip.style.top = `${e.clientY + 16}px`; tip.style.left = `${Math.max(8, Math.min(e.clientX + 12, innerWidth - tip.offsetWidth - 8))}px`;
  };
  box.onpointerleave = () => { cross.style.display = "none"; tip.hidden = true; };
}

const page = () => Object.hasOwn(PAGES, location.hash.slice(1)) ? location.hash.slice(1) : "overview";
function draw() {
  const p = page();
  const blank = state.server && !(link.status === "ready" && state.portfolio), list = link?.list ?? [];
  $("mode-demo").setAttribute("aria-pressed", !state.server); $("mode-server").setAttribute("aria-pressed", state.server);
  $("notice").textContent = !state.server ? "ข้อมูลตัวอย่างในหน้านี้ ชื่อ ราคา และยอดเงินสมมติขึ้น ไม่ใช่พอร์ตของคุณ" : blank ? "ข้อมูลจากเซิร์ฟเวอร์ IOS" : now.mode === "REAL" ? `พอร์ตจริงจากเซิร์ฟเวอร์: ${now.label}` : `ข้อมูลจำลองจากเซิร์ฟเวอร์: ${now.label} ไม่ใช่พอร์ตจริงของคุณ`;
  $("pick").innerHTML = state.server && !blank ? `<label for="portfolio">พอร์ต<select id="portfolio">${list.map(x => `<option value="${esc(x.portfolioId)}"${x.portfolioId === state.portfolio ? " selected" : ""}>${esc(x.label)} (${x.mode === "REAL" ? "จริง" : "จำลอง"})</option>`).join("")}</select></label><button id="retry">อ่านใหม่</button>` : "";
  $("nav").style.display = blank ? "none" : "";
  $("nav").innerHTML = Object.entries(PAGES).map(([k, v]) => `<a href="#${k}"${k === p ? ' aria-current="page"' : ""}>${v}</a>`).join("");
  $("main").innerHTML = (saved ? `<p class="panel" id="saved" role="status">${esc(saved)}</p>` : "") + (blank ? offline() + seed() : { overview, holdings, activity, performance: performancePage, record, health }[p]() + (state.server ? seed() : ""));
  $("method").textContent = blank ? "" : `วิธีคำนวณ ${now.method ?? METHOD} ${state.server ? "คำนวณบนเซิร์ฟเวอร์ IOS" : "ใช้โค้ดชุดเดียวกับเซิร์ฟเวอร์ IOS"} · ข้อมูล ณ ${date(day)}`;
  if (!blank) $("nav").querySelector("[aria-current]").scrollIntoView({ block: "nearest", inline: "center" });
  $("tip").hidden = true;
  if (!blank) chart();
}
const show = () => { if ($("preview")) $("preview").innerHTML = preview(); };
/** Ask the server to check the draft. Only the answer to the newest draft counts. */
async function check() {
  let entry, mine = prepared = null;
  try { entry = entryOf(draft()); } catch { return show(); }
  show();
  const form = state.draft;
  try { mine = await send(state.portfolio, crypto.randomUUID(), [entry]); } catch (e) { mine = { error: reason(e) }; }
  if (state.server && state.preview && state.draft === form) { prepared = mine; show(); }
}
async function save() {
  const op = prepared;
  op.busy = true; delete op.problem; show();
  try { const r = await commit(op); saved = done(r); state.draft = { form: state.draft.form ?? "trade" }; state.preview = false; await connect(); scrollTo(0, 0); }
  catch (e) { op.busy = false; op.problem = e.text ?? reason(e); show(); }
}
function add(entry) { propose(log, [entry], day); tried = [...tried, entry]; keep(tried); rebuild(); }

document.addEventListener("click", e => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.id === "mode-demo" || b.id === "mode-server") {
    Object.assign(state, { server: b.id === "mode-server", draft: {}, preview: false }); saved = ""; prepared = null; link = null;
    if (state.server) connect(); else { rebuild(); draw(); }
  }
  if (b.id === "retry") { saved = ""; connect(); }
  if (b.id === "seed") {
    if (!b.dataset.sure) { b.dataset.sure = "1"; b.textContent = "ยืนยันสร้างพอร์ตจำลอง"; return; }
    b.disabled = true; $("seeding").textContent = "กำลังบันทึก…";
    send(SEED, "artifact-demo-v1", demoLog.map(l => l.entry)).then(commit).then(r => { state.portfolio = SEED; saved = done(r); return connect(); }).catch(e => { b.disabled = false; $("seeding").textContent = e.text ?? reason(e); });
  }
  if (b.id === "confirm" && state.server) save();
  else if (b.id === "confirm") { try { const entry = entryOf(draft()); add(entry); saved = `เพิ่มแล้วในข้อมูลตัวอย่าง: ${describe(entry).join(" · ")}`; state.draft = { form: state.draft.form ?? "trade" }; state.preview = false; draw(); scrollTo(0, 0); } catch { draw(); } }
  if (b.id === "undo") { tried = tried.slice(0, -1); keep(tried); rebuild(); saved = "ย้อนรายการล่าสุดแล้ว"; draw(); }
  if (b.id === "reset") { tried = []; keep(tried); rebuild(); saved = "ล้างรายการที่เพิ่มเองแล้ว"; draw(); }
  if (b.id === "copy") navigator.clipboard.writeText(JSON.stringify({ schemaVersion: "ios.portfolio.entries/v1", mode: now.mode, entries: log }, null, 1)).then(() => { $("copied").textContent = "คัดลอกแล้ว"; }, () => { $("copied").textContent = "เบราว์เซอร์ไม่อนุญาตให้คัดลอก"; });
  if (b.dataset.void) {
    // First press asks, second press records.
    if (b.dataset.sure && state.server) {
      b.disabled = true; b.textContent = "กำลังบันทึก…";
      send(state.portfolio, crypto.randomUUID(), [{ type: "void", seq: +b.dataset.void, reason: "ยกเลิกจากหน้าพอร์ต" }]).then(commit).then(connect).catch(err => { b.textContent = err.text ?? reason(err); });
    } else if (b.dataset.sure) { try { add({ type: "void", seq: +b.dataset.void, reason: "ยกเลิกจากหน้าตัวอย่าง" }); draw(); } catch (err) { b.textContent = ISSUE[err.issue?.code] ?? "ยกเลิกไม่ได้"; b.disabled = true; } }
    else { b.dataset.sure = "1"; b.textContent = "ยืนยันยกเลิก"; }
  }
});
document.addEventListener("submit", e => { e.preventDefault(); state.preview = true; saved = ""; $("saved")?.remove(); if (state.server) check(); else show(); $("preview").scrollIntoView({ block: "nearest" }); });
document.addEventListener("input", e => {
  const id = e.target.id;
  if (id.startsWith("f-")) { state.draft = { ...state.draft, [id.slice(2)]: e.target.value }; state.preview = false; prepared = null; $("preview").innerHTML = ""; if (id === "f-form") { draw(); $("f-form").focus(); } }
  if (id === "group") { state.group = e.target.value; $("bars").innerHTML = bars(); }
  if (id === "portfolio") { Object.assign(state, { portfolio: e.target.value, draft: {}, preview: false }); saved = ""; connect(); }
  if (id === "filter" || id === "period") { state[id] = e.target.value; draw(); $(id).focus(); }
});
addEventListener("hashchange", () => { saved = ""; draw(); scrollTo(0, 0); });
let width = 0;
const sized = new ResizeObserver(() => { if (innerWidth !== width) { width = innerWidth; if (!state.server || link?.status === "ready" && state.portfolio) chart(); } });

const hot = window.claude?.hot;
hot?.snapshot?.(() => ({ ...state }));
const start = data => { state = { ...state, ...data }; rebuild(); if (state.server) connect(); else draw(); sized.observe(document.body); };
if (hot?.ready) hot.ready(start); else start(hot?.data ?? {});
