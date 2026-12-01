import { config } from "../config.js";
import { q } from "../db.js";
import { type Access, can } from "./auth.js";
import { AVAILABLE_SQL, READY_SQL } from "./stock.js";

/* ============================================================
   TechnoX GPT: the owner asks in Urdu or English ("aaj ki sale",
   "kaunsa laptop nahi bik raha", "Lahore se kitne log aaye") and
   gets answers from live CRM + website data. Runs on our server
   with no paid AI: questions are matched to report functions.
   Money figures only for people allowed to see them.
============================================================ */
const C = () => config.COMPANY_ID;
const rs = (n: number) => "Rs " + Math.round(n).toLocaleString("en-PK");
const lakh = (n: number) => (Math.abs(n) >= 100000 ? `Rs ${(n / 100000).toFixed(n >= 1e7 ? 0 : 1)} lakh` : rs(n));

export interface Period { from: string; to: string; label: string }
export interface GptAnswer { answer: string; intent: string; period?: Period; table?: { columns: string[]; rows: (string | number)[][] }; restricted?: boolean }

function pkToday() { return new Date(Date.now() + 5 * 3600000); }
const day = (d: Date) => d.toISOString().slice(0, 10);

export function parsePeriod(t: string): Period {
  const now = pkToday(); const today = day(now);
  const back = (n: number) => day(new Date(now.getTime() - n * 86400000));
  if (/\b(kal|yesterday|guzishta din)\b/.test(t)) return { from: back(1), to: back(1), label: "yesterday" };
  if (/(is hafte|this week|hafta|week)/.test(t)) { const dow = (now.getUTCDay() + 6) % 7; return { from: back(dow), to: today, label: "this week" }; }
  if (/(pichle mahine|last month)/.test(t)) {
    const f = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)); const l = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0));
    return { from: day(f), to: day(l), label: "last month" };
  }
  if (/(is mahine|this month|mahina|month)/.test(t)) return { from: today.slice(0, 8) + "01", to: today, label: "this month" };
  if (/(30 din|30 days|last 30)/.test(t)) return { from: back(29), to: today, label: "last 30 days" };
  if (/(saal|year)/.test(t)) return { from: today.slice(0, 5) + "01-01", to: today, label: "this year" };
  return { from: today, to: today, label: "today" };
}

type Report = (p: Period, a: Access) => Promise<GptAnswer>;
const money = (a: Access) => can(a, "gpt.financials", "dashboard.financials");

const reports: Record<string, Report> = {
  async sales(p, a) {
    /* F-P1-1 (QA final, 13 Nov 2026): profit used to be
       SUM(line_total − unit_cost*qty) over invoice items — PRE-discount —
       while sales is SUM(grand_total), POST-discount, so profit exceeded
       sales by exactly the discounts (live: profit Rs 6.2L > sales Rs 6.1L).
       The fix subtracts the ORDER-level discount only, once per invoice:
       line_total is already net of LINE discounts (line_total =
       qty*price − line_discount + tax), and discount_total =
       SUM(line_discount) + order discount, so the order-level part is
       discount_total − SUM(line_discount). Profit is computed per
       invoice and then summed — subtracting the per-invoice discount
       inside the joined SUM would multiply it by the item count.
       Caveat (not fixed here): unit_cost is Rs 0 for 27 products, so
       profit still leans toward revenue until real purchase prices exist. */
    const [s] = await q<any[]>(
      `SELECT COUNT(*) AS n, COALESCE(SUM(i.grand_total), 0) AS total,
              COALESCE((SELECT SUM(x.profit) FROM (
                         SELECT COALESCE(SUM(ii.line_total - COALESCE(ii.unit_cost, 0) * ii.quantity), 0)
                                - (COALESCE(i2.discount_total, 0) - COALESCE(SUM(ii.line_discount), 0)) AS profit
                           FROM invoices i2 JOIN invoice_items ii ON ii.invoice_id = i2.id
                          WHERE i2.company_id = ? AND i2.invoice_date BETWEEN ? AND ? AND i2.status NOT IN ('cancelled','draft','void')
                          GROUP BY i2.id, i2.discount_total) x), 0) AS profit
         FROM invoices i WHERE i.company_id = ? AND i.invoice_date BETWEEN ? AND ? AND i.status NOT IN ('cancelled','draft','void')`,
      [C(), p.from, p.to, C(), p.from, p.to]);
    const [o] = await q<any[]>(`SELECT COUNT(*) AS n, COALESCE(SUM(total - discount), 0) AS t FROM tx_online_orders WHERE company_id = ? AND DATE(created_at + INTERVAL 5 HOUR) BETWEEN ? AND ?`, [C(), p.from, p.to]);
    const byCh = await q<any[]>(`SELECT channel, COUNT(*) AS n FROM tx_online_orders WHERE company_id = ? AND DATE(created_at + INTERVAL 5 HOUR) BETWEEN ? AND ? GROUP BY channel`, [C(), p.from, p.to]);
    const ch = byCh.map((r) => `${r.n} ${r.channel}`).join(", ");
    if (!money(a)) return { intent: "sales", period: p, restricted: true, answer: `${p.label}: ${s.n} invoices in the CRM and ${o.n} online orders${ch ? ` (${ch})` : ""}. Amounts are hidden for your role.` };
    return { intent: "sales", period: p, answer:
      `Sale ${p.label}: ${lakh(Number(s.total))} from ${s.n} invoices, estimated profit ${lakh(Number(s.profit))}. ` +
      `Online orders: ${o.n}${ch ? ` (${ch})` : ""} worth ${lakh(Number(o.t))}, these become invoices when dispatched.` };
  },

  async top(p) {
    const rows = await q<any[]>(
      `SELECT COALESCE(p.name, ii.description) AS name, SUM(ii.quantity) AS qty FROM invoice_items ii JOIN invoices i ON i.id = ii.invoice_id
         LEFT JOIN products p ON p.id = ii.product_id WHERE i.company_id = ? AND i.invoice_date BETWEEN ? AND ? AND i.status NOT IN ('cancelled','draft','void')
        GROUP BY COALESCE(p.name, ii.description) ORDER BY qty DESC LIMIT 5`, [C(), p.from, p.to]);
    if (!rows.length) return { intent: "top", period: p, answer: `No laptops sold ${p.label} yet.` };
    return { intent: "top", period: p, answer: `Best sellers ${p.label}: ` + rows.map((r, i) => `${i + 1}. ${r.name} (${Number(r.qty)})`).join(", "),
      table: { columns: ["Laptop", "Sold"], rows: rows.map((r) => [r.name, Number(r.qty)]) } };
  },

  async slow(_p, a) {
    const rows = await q<any[]>(
      `SELECT * FROM (SELECT p.name, p.purchase_price, ${READY_SQL("p")} AS ready,
              DATEDIFF(NOW(), COALESCE((SELECT MAX(m.created_at) FROM crm_stock_moves m WHERE m.product_id = p.id AND m.qty < 0), p.created_at)) AS days
         FROM products p WHERE p.company_id = ? AND p.status = 'active') x WHERE x.ready > 0 AND x.days >= 30 ORDER BY x.days DESC LIMIT 10`, [C()]);
    if (!rows.length) return { intent: "slow", answer: "No laptop has been sitting more than 30 days without a sale." };
    const cost = rows.reduce((s, r) => s + Number(r.purchase_price) * Number(r.ready), 0);
    return { intent: "slow", answer: `${rows.length} laptops haven't sold in 30+ days${money(a) ? `, ${lakh(cost)} at cost` : ""}: ` + rows.slice(0, 5).map((r) => `${r.name} (${r.days} days)`).join(", ") + ". Consider a price cut or a reseller bonus on these.",
      table: { columns: ["Laptop", "Units", "Days without sale"], rows: rows.map((r) => [r.name, Number(r.ready), Number(r.days)]) } };
  },

  async stock(_p, a) {
    const rows = await q<any[]>(`SELECT p.name, p.purchase_price, ${READY_SQL("p")} AS ready, ${AVAILABLE_SQL("p")} AS free FROM products p WHERE p.company_id = ? AND p.status = 'active'`, [C()]);
    const units = rows.reduce((s, r) => s + Number(r.ready), 0);
    const value = rows.reduce((s, r) => s + Number(r.ready) * Number(r.purchase_price), 0);
    const out = rows.filter((r) => Number(r.ready) === 0).length;
    const [inc] = await q<any[]>(`SELECT COUNT(*) AS n, COALESCE(SUM(units), 0) AS u FROM tx_listings WHERE company_id = ? AND type = 'incoming' AND status <> 'closed'`, [C()]);
    return { intent: "stock", answer: `${units} laptops ready to sell across ${rows.length - out} models${money(a) ? ` (${lakh(value)} at cost)` : ""}; ${out} models out of stock. Incoming: ${Number(inc.u)} units in ${inc.n} batches.` };
  },

  async visitors(p) {
    const [t] = await q<any[]>(`SELECT COUNT(DISTINCT visitor_id) AS v FROM tx_events WHERE company_id = ? AND DATE(created_at + INTERVAL 5 HOUR) BETWEEN ? AND ?`, [C(), p.from, p.to]);
    const cities = await q<any[]>(`SELECT COALESCE(city, 'Unknown') AS city, COUNT(DISTINCT visitor_id) AS v FROM tx_events WHERE company_id = ? AND DATE(created_at + INTERVAL 5 HOUR) BETWEEN ? AND ? GROUP BY COALESCE(city, 'Unknown') ORDER BY v DESC LIMIT 6`, [C(), p.from, p.to]);
    return { intent: "visitors", period: p, answer: `${t.v} people visited the website and app ${p.label}. ` + (cities.length ? "By city: " + cities.map((c) => `${c.city} ${c.v}`).join(", ") + "." : ""),
      table: { columns: ["City", "Visitors"], rows: cities.map((c) => [c.city, Number(c.v)]) } };
  },

  async notBought(p) {
    /* buyers joined as a derived table (works on MySQL 8 and MariaDB) */
    const rows = await q<any[]>(
      `SELECT pr.name, COUNT(DISTINCT e.visitor_id) AS viewers, COUNT(DISTINCT b.visitor_id) AS buyers
         FROM tx_events e JOIN products pr ON pr.id = e.product_id
         LEFT JOIN (SELECT DISTINCT o.visitor_id, soi.product_id FROM tx_online_orders o
                      JOIN sales_order_items soi ON soi.sales_order_id = o.sales_order_id WHERE o.visitor_id IS NOT NULL) b
           ON b.visitor_id = e.visitor_id AND b.product_id = e.product_id
        WHERE e.company_id = ? AND e.type = 'product_view' AND DATE(e.created_at + INTERVAL 5 HOUR) BETWEEN ? AND ?
        GROUP BY pr.id, pr.name ORDER BY COUNT(DISTINCT e.visitor_id) - COUNT(DISTINCT b.visitor_id) DESC LIMIT 5`, [C(), p.from, p.to]);
    if (!rows.length) return { intent: "notBought", period: p, answer: `No product views recorded ${p.label}.` };
    return { intent: "notBought", period: p, answer: `Most looked at but not bought (${p.label}): ` + rows.map((r) => `${r.name} (${r.viewers} viewed, ${r.buyers} bought)`).join(", ") + ". Check price or photos on these.",
      table: { columns: ["Laptop", "Viewed", "Bought"], rows: rows.map((r) => [r.name, Number(r.viewers), Number(r.buyers)]) } };
  },

  async leads(p) {
    const rows = await q<any[]>(`SELECT COALESCE(source, 'other') AS source, COUNT(*) AS n, SUM(status = 'won') AS won FROM crm_leads WHERE company_id = ? AND DATE(created_at + INTERVAL 5 HOUR) BETWEEN ? AND ? GROUP BY COALESCE(source, 'other') ORDER BY n DESC`, [C(), p.from, p.to]);
    const total = rows.reduce((s, r) => s + Number(r.n), 0), won = rows.reduce((s, r) => s + Number(r.won), 0);
    return { intent: "leads", period: p, answer: `${total} leads ${p.label}, ${won} won. ` + (rows.length ? "From: " + rows.map((r) => `${r.source} ${r.n}`).join(", ") + "." : ""),
      table: { columns: ["Source", "Leads", "Won"], rows: rows.map((r) => [r.source, Number(r.n), Number(r.won)]) } };
  },

  async chats(p) {
    const [c] = await q<any[]>(
      `SELECT COUNT(*) AS n, SUM(status = 'waiting_staff') AS waiting, SUM(handled_by = 'ai' AND status <> 'waiting_staff') AS ai FROM tx_conversations WHERE company_id = ? AND DATE(created_at + INTERVAL 5 HOUR) BETWEEN ? AND ?`, [C(), p.from, p.to]);
    const topics = await q<any[]>(`SELECT COALESCE(topic, 'general') AS t, COUNT(*) AS n FROM tx_conversations WHERE company_id = ? AND DATE(created_at + INTERVAL 5 HOUR) BETWEEN ? AND ? GROUP BY COALESCE(topic, 'general') ORDER BY n DESC`, [C(), p.from, p.to]);
    return { intent: "chats", period: p, answer: `${c.n} chats ${p.label}: AI handled ${Number(c.ai ?? 0)}, ${Number(c.waiting ?? 0)} waiting for staff now. Topics: ${topics.map((t) => `${t.t} ${t.n}`).join(", ") || "none"}.` };
  },

  async orders() {
    const rows = await q<any[]>(`SELECT h.status, COUNT(*) AS n FROM tx_online_orders o JOIN crm_order_handovers h ON h.id = o.handover_id WHERE o.company_id = ? AND h.status IN ('pending','invoiced','shipped') GROUP BY h.status`, [C()]);
    const m = Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
    return { intent: "orders", answer: `Online orders to handle: ${m.pending ?? 0} waiting to be packed, ${m.invoiced ?? 0} packed, ${m.shipped ?? 0} with the courier.` };
  },

  async resellers(_p, a) {
    const [r] = await q<any[]>(`SELECT COUNT(*) AS n, SUM(status = 'active') AS active, SUM(status = 'pending') AS pending FROM tx_resellers WHERE company_id = ?`, [C()]);
    const [p] = await q<any[]>(`SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS amt FROM tx_payouts WHERE company_id = ? AND status = 'requested'`, [C()]);
    return { intent: "resellers", answer: `${Number(r.active ?? 0)} active resellers, ${Number(r.pending ?? 0)} waiting for approval. ${p.n} payout requests${money(a) ? ` totalling ${lakh(Number(p.amt))}` : ""}.` };
  },
};

const INTENTS: [string, RegExp][] = [
  ["notBought", /(not bought|dekh(a|e|te) (par|lekin|magar)|explored|viewed but|nahi khareed|nahin khareed)/],
  ["slow", /(slow|purana stock|old stock|pada hua|para hua|not selling|nahi bik raha|dead stock)/],
  ["top", /(top|best sell|zyada bik|sab se zyada|most sold)/],
  ["visitors", /(visitor|log aaye|logon|traffic|city|shehar|lahore|karachi|islamabad|website par)/],
  ["leads", /(lead|inquir|enquir)/],
  ["chats", /(chat|message|inbox|whatsapp)/],
  ["resellers", /(reseller|affiliate|payout|partner program)/],
  ["orders", /(dispatch|deliver|courier|pending order|online order|order)/],
  ["stock", /(stock|inventory|kitne laptop|maal)/],
  ["sales", /(sale|sell|bikri|revenue|profit|munafa|kamai|income|amdani)/],
];

export async function askGpt(question: string, a: Access): Promise<GptAnswer> {
  const t = ` ${question.toLowerCase()} `;
  const p = parsePeriod(t);
  const hit = INTENTS.find(([, re]) => re.test(t));
  if (!hit) {
    return { intent: "help", answer: "Main yeh bata sakta hoon: sale aur profit, best sellers, purana stock, stock count, visitors by city, dekhe lekin nahi khareede gaye laptops, leads, chats, online orders, resellers. Misal: \"aaj ki sale\", \"is hafte Lahore se kitne visitors\"." };
  }
  return reports[hit[0]](p, a);
}

/* Morning WhatsApp summary for the owner */
export async function dailySummary(a: Access) {
  const y = parsePeriod("yesterday");
  const parts = await Promise.all([reports.sales(y, a), reports.orders(y, a), reports.chats(y, a), reports.visitors(y, a), reports.slow(y, a)]);
  return `TechnoX summary for ${y.from}\n\n` + parts.map((p) => "- " + p.answer).join("\n");
}
