import { fairDr, fixed, positive, premium, unitFair } from "./fair-dr.js";
const $ = id => document.getElementById(id);
const make = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids.filter(k => k != null)); return e; };
const START = ["NVDA80", "AAPL80", "TSLA80", "TENCENT80", "BABA80", "TOYOTA80"], MAX = 10;
const REASONS = {
  DR_MISSING: "ไม่มีราคา DR", UNDERLYING_MISSING: "ไม่มีราคาหุ้นแม่", FX_MISSING: "ไม่มีอัตราแลกเปลี่ยน", RATIO_INVALID: "Ratio ไม่ถูกต้อง",
  TIME_UNKNOWN: "ไม่ทราบเวลาของราคา", TIME_IN_FUTURE: "เวลาของราคาผิดปกติ", UNDERLYING_OLD: "ราคาหุ้นแม่เก่ากว่า 4 วัน", DR_OLD: "ราคา DR เก่ากว่า 4 วัน", FX_OLD: "ค่าเงินเก่ากว่า 3 วัน",
  DR_OLDER_THAN_UNDERLYING: "DR ยังไม่ซื้อขายหลังหุ้นแม่ขยับ", RATIO_SUSPECT: "ห่างเกิน 40% Ratio อาจเปลี่ยนหรือหุ้นแม่แตกพาร์ จึงไม่แสดงค่า", MARKET_OPEN: "หุ้นแม่ยังเปิดตลาด" };
const ERRORS = { needs_reauth: "ต้องเชื่อมต่อ NoteMesh ใหม่ใน Settings ของ Claude", server_not_connected: "บัญชีนี้ยังไม่ได้เชื่อม NoteMesh",
  tool_error: "NoteMesh ดึงราคาไม่สำเร็จ", blocked_by_policy: "ไม่ได้รับอนุญาตให้เรียก NoteMesh" };

// Minutes, from https://help.yahoo.com/kb/SLN2310.html (read 2026-12-23). US listings are left out: the page does not state NYSE.
const DELAY = { BK: 15, HK: 15, VN: 15, PA: 15, AS: 15, DE: 15, T: 20, SI: 20, TW: 20, TWO: 20, MI: 20, SS: 30, SZ: 30 };
const delay = providerSymbol => { const m = DELAY[providerSymbol.split(".")[1]]; return m ? ` · ตลาดเปิดอยู่จะช้าราว ${m} นาที` : ""; };

let registry, terms, list = START, picked = START[0], results = new Map(), prefs = null, edits = {}, group = null;
/** Underlying -> { at, results } of one fetch, so every DR in a comparison is priced against the same underlying and FX quotes. */
const compared = new Map();
const LAG = 30; // minutes behind the group's newest DR trade after which a gap is shown but not ranked

const ago = iso => {
  if (!iso) return "ไม่ทราบเวลา";
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  return m < 60 ? `${m} นาทีก่อน` : m < 2880 ? `${Math.round(m / 60)} ชม.ก่อน` : `${Math.round(m / 1440)} วันก่อน`;
};
const clock = iso => new Date(iso).toLocaleString("th-TH", { timeZone: "Asia/Bangkok", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const signed = pct => pct === null ? "–" : `${pct.startsWith("-") ? "−" : Number(pct) ? "+" : ""}${pct.replace("-", "")}%`;
const tone = pct => pct === null || !Number(pct) ? "" : pct.startsWith("-") ? "down" : "up";
const trim = text => text.includes(".") ? text.replace(/\.?0+$/, "") : text;
/** Recalculated now, so an old snapshot shows as old. */
function evaluate(symbol) {
  const legs = results.get(symbol)?.legs, dr = terms.get(symbol);
  return legs && fairDr({ ...legs, underlyingClose: legs.underlying?.close ?? null, drUnits: dr.drUnits, underlyingUnits: dr.underlyingUnits, now: new Date().toISOString() });
}

function pick(symbol) {
  picked = symbol; group = terms.get(symbol).underlying; edits = {}; draw();
  if (innerWidth <= 1050) $("detail").scrollIntoView({ block: "start" });
}
const siblings = underlying => [...terms.values()].filter(d => d.underlying === underlying);

function rank({ results, at }) {
  const legs = results.find(r => r.legs?.underlying && r.legs.usdThb)?.legs;
  const newest = Math.max(...results.map(r => Date.parse(r.legs?.dr?.quoteAt) || 0));
  const rows = results.map(r => {
    const dr = terms.get(r.symbol), quote = r.legs?.dr;
    const f = legs && quote ? fairDr({ ...legs, dr: quote, underlyingClose: null, drUnits: dr.drUnits, underlyingUnits: dr.underlyingUnits, now: at }).indicative : null;
    const pct = f?.premiumPct ?? f?.gapFromLastDrPct ?? null, late = quote?.quoteAt ? (newest - Date.parse(quote.quoteAt)) / 60000 : null;
    const why = !quote ? REASONS.DR_MISSING : !f ? "ไม่มีราคาหุ้นแม่หรือค่าเงิน" : pct === null ? f.reasons.map(x => REASONS[x]).join(", ")
      : late === null ? REASONS.TIME_UNKNOWN : f.reasons.includes("DR_OLD") ? REASONS.DR_OLD : late > LAG ? "ราคาเก่ากว่าตัวอื่น ไม่จัดอันดับ" : null;
    return { dr, quote, fair: f?.fairThb, pct, why, tags: [] };
  }).sort((a, b) => !!a.why - !!b.why || (a.pct ?? Infinity) - (b.pct ?? Infinity));
  const ranked = rows.filter(r => !r.why);
  if (ranked.length > 1) {
    ranked[0].tags.push(Number(ranked[0].pct) < 0 ? "Discount มากสุด" : "Premium ต่ำสุด");
    ranked.reduce((a, b) => Math.abs(b.pct) < Math.abs(a.pct) ? b : a).tags.push("ใกล้ Fair สุด");
  }
  return { rows, legs };
}

function drawCompare() {
  const box = $("compare"), all = group ? siblings(group) : [];
  if (all.length < 2) return box.replaceChildren();
  const data = compared.get(group), short = group.split(":")[1];
  const head = make("div", { className: "head" }, make("h2", { textContent: `เทียบ ${short} ทั้ง ${all.length} ตัว` }),
    make("button", { textContent: data ? "ดึงใหม่" : "ดึงราคาเทียบ", disabled: busy, onclick: () => pull(all.map(d => d.symbol), group) }));
  if (!data) return box.replaceChildren(head, make("p", { className: "small soft", textContent: all.map(d => d.symbol).join(", ") }));
  const { rows, legs } = rank(data);
  box.replaceChildren(head,
    make("p", { className: "small soft", textContent: `ดึงเมื่อ ${clock(data.at)}${legs ? ` · ทุกตัวเทียบกับหุ้นแม่ ${legs.underlying.price} ${all[0].currency} (${clock(legs.underlying.quoteAt)})` : ""}` }),
    make("table", {}, make("thead", {}, make("tr", {}, ...["DR", "ราคา DR", "ห่างจาก Fair"].map(t => make("th", { textContent: t })))),
      make("tbody", {}, ...rows.map(r => {
        const row = make("tr", {},
          make("td", {}, make("button", { className: "link", textContent: r.dr.symbol, onclick: () => pick(r.dr.symbol) }), make("small", { textContent: r.dr.issuer }),
            ...r.tags.map(t => make("span", { className: "tag", textContent: t }))),
          make("td", {}, make("span", { textContent: r.quote?.price ?? "–" }), r.quote && make("small", { textContent: r.quote.quoteAt ? clock(r.quote.quoteAt) : "ไม่ทราบเวลา" })),
          make("td", {}, make(r.why ? "span" : "b", { className: r.why ? "soft" : tone(r.pct), textContent: signed(r.pct) }), r.fair && make("small", { textContent: `Fair ${r.fair}` }), r.why && make("small", { textContent: r.why })));
        row.setAttribute("aria-selected", r.dr.symbol === picked);
        return row;
      }))),
    make("p", { className: "small soft", textContent: `คิดจากราคาซื้อขายล่าสุด ไม่ใช่ Bid/Offer ตัวที่ซื้อขายก่อนตัวล่าสุดของกลุ่มเกิน ${LAG} นาทีจะไม่ถูกจัดอันดับ` }));
}

function drawRows() {
  $("rows").replaceChildren(...list.map(symbol => {
    const dr = terms.get(symbol), legs = results.get(symbol)?.legs, fair = evaluate(symbol), f = fair?.indicative;
    const cell = (label, ...kids) => { const td = make("td", {}, ...kids); td.dataset.l = label; return td; };
    const name = make("button", { className: "link", textContent: symbol, onclick: () => pick(symbol) });
    const pct = f?.premiumPct ?? f?.gapFromLastDrPct ?? null;
    const row = make("tr", {},
      cell("DR", name, make("small", { textContent: `${dr.underlying} · ${dr.issuer}` })),
      cell("ราคา DR", make("span", { textContent: legs?.dr?.price ?? "–" }), legs?.dr && make("small", { textContent: ago(legs.dr.quoteAt) })),
      cell("Fair ล่าสุด", make("b", { textContent: f?.fairThb ?? "–" }), legs?.underlying && make("small", { textContent: `หุ้นแม่ ${ago(legs.underlying.quoteAt)}` })),
      cell("Premium", f?.premiumPct != null ? make("b", { className: tone(pct), textContent: signed(pct) }) : make("span", { className: "soft", textContent: signed(pct) }),
        f?.gapFromLastDrPct != null && make("small", { textContent: "ห่างจาก Fair" }) || null),
      cell("Fair จากราคาปิด", make("span", { textContent: fair?.reference.fairThb ?? "–" })),
      cell("สถานะ", make("span", { textContent: !legs ? "ยังไม่ได้ดึงราคา" : f.reasons.map(r => REASONS[r]).join(", ")
        || (legs.underlying.close ? `นอกเวลาตลาดหุ้นแม่ เทียบกับราคาเมื่อ ${clock(legs.underlying.quoteAt)}` : "เทียบได้") })));
    row.setAttribute("aria-selected", symbol === picked);
    return row;
  }));
}

function drawDetail() {
  const box = $("detail"), dr = terms.get(picked);
  if (!dr) return box.replaceChildren();
  const legs = results.get(picked)?.legs, local = legs?.usdLocal === "USD" ? "1" : legs?.usdLocal?.price;
  const fx = legs?.usdThb && local ? unitFair("1", legs.usdThb.price, local, "1", "1") : null;
  const session = legs?.underlying && (legs.underlying.session === "extended" ? "นอกเวลาปกติ" : legs.underlying.close ? "ราคาปิด" : "ตลาดเปิด");
  const given = { dr: legs?.dr?.price ?? "", underlying: legs?.underlying?.price ?? "", fx: fx ? trim(fixed(fx, 8)) : "", drUnits: dr.drUnits, underlyingUnits: dr.underlyingUnits };
  const field = (key, label, note) => make("label", {}, label, make("input", { id: `in-${key}`, inputMode: "decimal", autocomplete: "off", value: edits[key] ?? given[key],
    oninput: e => { edits[key] = e.target.value.trim(); if (edits[key] === given[key]) delete edits[key]; total(); } }), note && make("small", { textContent: note }));
  const sum = make("div", { className: "sum" });
  const total = () => {
    const v = { ...given, ...edits }, own = Object.keys(edits).length > 0;
    const system = evaluate(picked)?.indicative;
    let value, pct, note;
    if (own || !system) {
      const fair = unitFair(v.underlying, v.fx, "1", v.drUnits, v.underlyingUnits);
      value = fair && fixed(fair, 4); pct = fair && premium(v.dr, fair); pct = pct ? fixed(pct, 2) : null;
      note = !fair ? "กรอกราคาหุ้นแม่ ค่าเงิน และ Ratio เป็นตัวเลขมากกว่า 0" : positive(v.dr) ? "ส่วนต่างจากค่าที่คุณกรอก ยังไม่ได้ตรวจเวลาหรือแหล่งที่มา" : "กรอกราคา DR เพื่อดูส่วนต่าง";
    } else {
      value = system.fairThb; pct = system.premiumPct ?? system.gapFromLastDrPct;
      note = [system.premiumPct !== null ? "Premium เทียบ Fair ล่าสุด" : pct !== null ? "ราคา DR ล่าสุดห่างจาก Fair" : null, ...system.reasons.map(r => REASONS[r])].filter(Boolean).join(" · ");
    }
    sum.replaceChildren(make("span", { textContent: own ? "Fair จากค่าที่กรอก" : "Fair ล่าสุด" }), make("strong", { textContent: value ? `${value} บาท` : "–" }),
      make("b", { className: tone(pct ?? null), textContent: pct == null ? "" : signed(pct) }), make("p", { className: "small soft", textContent: note }));
    reset.hidden = !own;
  };
  const reset = make("button", { textContent: "ใช้ค่าจากระบบ", onclick: () => { edits = {}; drawDetail(); } });
  const close = legs?.underlying?.close;
  box.replaceChildren(make("div", {}, make("h2", { textContent: picked }), make("p", { className: "soft", textContent: `${dr.underlyingName} · ${dr.underlying}` })), sum,
    make("form", { onsubmit: e => e.preventDefault() },
      field("dr", "ราคา DR (บาท)", legs?.dr && `ซื้อขายล่าสุด ${clock(legs.dr.quoteAt)} (${ago(legs.dr.quoteAt)})${delay(".BK")} ใส่ราคาจากแอปโบรกเกอร์แทนได้`),
      field("underlying", `ราคาหุ้นแม่ (${dr.currency})`, legs?.underlying && `${session} ${clock(legs.underlying.quoteAt)} (${ago(legs.underlying.quoteAt)})${delay(dr.providerSymbol)}${close && close.price !== legs.underlying.price ? ` · ปิดปกติ ${close.price}` : ""}`),
      field("fx", `บาทต่อ 1 ${dr.currency}`, legs?.usdThb && `${dr.currency === "USD" ? "USDTHB" : `USDTHB ÷ USD${dr.currency}`} ${clock(legs.usdThb.quoteAt)} (${ago(legs.usdThb.quoteAt)})`),
      field("drUnits", "จำนวน DR"), field("underlyingUnits", "ต่อหุ้นแม่")),
    make("div", { className: "act" }, reset, list.includes(picked) ? make("button", { textContent: "ลบออกจากรายการ", onclick: () => save(list.filter(s => s !== picked)) })
      : make("button", { textContent: "เพิ่มในรายการ", onclick: () => add(picked) }),
      make("a", { href: `https://www.settrade.com/th/equities/dr/quote/${encodeURIComponent(picked)}/overview`, target: "_blank", rel: "noopener", textContent: "ตรวจ Ratio ที่ SETTRADE", className: "small" })));
  total();
}
const draw = () => { drawRows(); drawCompare(); drawDetail(); };

function show(data, live) {
  for (const r of data.results) if (r.legs) results.set(r.symbol, r);
  $("fresh").textContent = `${live ? "ดึงราคาเมื่อ" : "ราคาที่บันทึกไว้เมื่อ"} ${clock(data.retrievedAt)}`;
}
const say = text => { $("notice").textContent = text; $("notice").hidden = !text; };

async function save(next) {
  list = next; if (!list.includes(picked)) { picked = list[0]; edits = {}; }
  draw();
  if (!prefs) return say("รายการนี้จะไม่ถูกจำไว้ เพราะเปิดที่เก็บข้อมูลไม่ได้");
  try { await prefs.set({ list }); } catch { say("บันทึกรายการไม่สำเร็จ"); }
}
function add(symbol) {
  $("q").value = ""; $("hits").replaceChildren();
  if (!list.includes(symbol) && list.length >= MAX) return say(`ใส่ได้ไม่เกิน ${MAX} ตัว เพื่อไม่ให้ดึงราคาถี่เกินไป ลบบางตัวออกก่อน`);
  picked = symbol; group = terms.get(symbol).underlying; edits = {}; say("");
  if (list.includes(symbol)) draw(); else save([...list, symbol]);
}
$("q").oninput = () => {
  const words = $("q").value.trim().toUpperCase().split(/\s+/).filter(Boolean);
  if (!words.length || !terms) return $("hits").replaceChildren();
  const found = [...terms.values()].filter(d => words.every(w => `${d.symbol} ${d.issuer} ${d.underlying} ${d.underlyingName}`.toUpperCase().includes(w)))
    .sort((a, b) => b.symbol.startsWith(words[0]) - a.symbol.startsWith(words[0])).slice(0, 30);
  const same = found.length ? siblings(found[0].underlying) : [];
  $("hits").replaceChildren(...same.length > 1 ? [make("button", { type: "button", className: "all", textContent: `เทียบ ${same[0].underlying.split(":")[1]} ทั้ง ${same.length} ตัว`,
    onclick: () => { $("q").value = ""; $("hits").replaceChildren(); group = same[0].underlying; pull(same.map(d => d.symbol), group); } })] : [], ...found.length ? found.map(d => make("button", { type: "button", onclick: () => add(d.symbol) }, d.symbol,
    make("small", { textContent: `${d.underlyingName} · ${d.issuer} · ${d.drUnits}:${d.underlyingUnits}` }))) : [make("p", { textContent: "ไม่พบ DR นี้" })]);
};
$("q").onkeydown = e => { if (e.key === "Escape") { $("q").value = ""; $("hits").replaceChildren(); } if (e.key === "Enter") $("hits").querySelector("button:not(.all)")?.click(); };

let busy = false;
/** Fetches these DRs in one call. With an underlying, the answer also becomes that comparison. */
async function pull(symbols, underlying) {
  if (busy) return;
  const button = $("refresh"); busy = button.disabled = true; button.textContent = "กำลังดึงราคา…"; say(""); draw();
  try {
    const mcp = await window.claude?.use("mcp");
    if (!mcp) throw { code: "server_not_connected" };
    const { payload } = await mcp.callTool("NoteMesh", "get_fair_dr", { symbols }, { cache: false });
    const data = typeof payload === "string" ? JSON.parse(payload) : payload;
    show(data, true);
    if (underlying) compared.set(underlying, { at: data.retrievedAt, results: data.results });
    const failed = data.results.filter(r => r.error || Object.keys(r.errors).length);
    const codes = new Set(failed.flatMap(r => r.error ? [r.error] : Object.values(r.errors)));
    if (failed.length) say(`ราคาไม่ครบ: ${failed.map(r => r.symbol).join(", ")} (${[...codes].join(", ")})${codes.has("provider_cooling_down") ? " Yahoo จำกัดการดึงราคา ลองใหม่หลัง 1 ชั่วโมง" : ""}`);
  } catch (error) {
    // For tool_error the message is the server's own code, such as invalid_dr_registry.
    const code = [error?.code, error?.message].filter(Boolean).join(": ").slice(0, 200) || String(error);
    say(`${ERRORS[error?.code] ?? "เรียกเครื่องมือราคาบน NoteMesh ไม่ได้"} (${code}) ระหว่างนี้แก้ราคาเองในช่องคำนวณได้`);
  }
  busy = button.disabled = false; button.textContent = "ดึงราคาล่าสุด"; draw();
}
$("refresh").onclick = () => pull(list);

const load = async name => { const r = await fetch(name); if (!r.ok) throw new Error(name); return r.json(); };
try {
  registry = await load("registry.json");
  terms = new Map(registry.drs.map(([symbol, issuer, underlying, underlyingName, providerSymbol, currency, drUnits, underlyingUnits]) =>
    [symbol, { symbol, issuer, underlying, underlyingName, providerSymbol, currency, drUnits, underlyingUnits }]));
  // Keep what was typed when a new version reloads the page.
  window.claude?.hot?.snapshot?.(() => ({ picked, edits }));
  await window.claude?.hot?.ready?.(d => { if (terms.has(d?.picked)) ({ picked, edits } = d); });
  $("ratio").textContent = `Ratio ของ DR ${terms.size} ตัว อ่านเมื่อ ${new Date(registry.observedAt).toLocaleDateString("th-TH", { dateStyle: "long", timeZone: "Asia/Bangkok" })} (${registry.source}) หากมีการปรับ Ratio หลังจากนั้น ให้แก้ในช่องคำนวณ`;
  group = terms.get(picked)?.underlying;
  $("fresh").textContent = "ยังไม่ได้ดึงราคา";
  await load("snapshot.json").then(data => show(data, false), () => {});
  draw();
  const db = await window.claude?.use("db");
  if (db) {
    const doc = db.doc("prefs/watchlist"), saved = await doc.get();
    prefs = doc;
    if (saved.exists && list === START) { list = saved.data().list.filter(s => terms.has(s)); if (!list.includes(picked)) { picked = list[0]; group = terms.get(picked)?.underlying; edits = {}; } draw(); }
  }
} catch { say("โหลดรายชื่อ DR ไม่สำเร็จ ลองเปิดหน้านี้ใหม่"); }
