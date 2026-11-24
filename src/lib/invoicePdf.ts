import PDFDocument from "pdfkit";

/* Client 22 Nov 2026: "Bill must be made, invoice generated and shared as a
   PDF in chat". Builds a one-page A4 invoice from the CRM invoice row and
   its lines. Built-in Helvetica only (no font files to ship); amounts are
   printed as "Rs 47,999". Pure function: data in, PDF bytes out. */
export interface InvoicePdfData {
  invoiceNumber: string;
  invoiceDate: string | Date | null;
  orderNumber?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  items: { description: string; quantity: number; unitPrice: number; lineTotal: number }[];
  subtotal: number;
  discount: number;
  tax: number;
  shipping: number;
  total: number;
  paid: number;
  balance: number;
  shop: { name: string; address: string; phone: string };
}

const rs = (n: number) => `Rs ${Math.round(Number(n) || 0).toLocaleString("en-PK")}`;
const day = (d: string | Date | null) => {
  if (!d) return "";
  const x = new Date(d);
  return Number.isNaN(x.getTime()) ? String(d) : x.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
};

export function buildInvoicePdf(d: InvoicePdfData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 48, info: { Title: `Invoice ${d.invoiceNumber}`, Author: d.shop.name } });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const L = 48, R = 547, W = R - L;
    doc.font("Helvetica-Bold").fontSize(20).fillColor("#0B0F19").text(d.shop.name, L, 48);
    doc.font("Helvetica").fontSize(9).fillColor("#5B6475").text(d.shop.address, L, 74, { width: 300 }).text(d.shop.phone);
    doc.font("Helvetica-Bold").fontSize(22).fillColor("#0B0F19").text("INVOICE", L, 48, { width: W, align: "right" });
    doc.font("Helvetica").fontSize(10).fillColor("#0B0F19")
      .text(d.invoiceNumber, L, 76, { width: W, align: "right" })
      .text(day(d.invoiceDate), { width: W, align: "right" });
    if (d.orderNumber) doc.fillColor("#5B6475").text(`Order ${d.orderNumber}`, { width: W, align: "right" });

    let y = 140;
    doc.moveTo(L, y).lineTo(R, y).strokeColor("#E4E7EC").stroke();
    y += 12;
    doc.font("Helvetica-Bold").fontSize(9).fillColor("#5B6475").text("BILL TO", L, y);
    doc.font("Helvetica").fontSize(11).fillColor("#0B0F19").text(d.customerName || "Customer", L, y + 13);
    if (d.customerPhone) doc.fontSize(10).fillColor("#5B6475").text(d.customerPhone, L, y + 28);
    y += 56;

    const cols = { desc: L, qty: 340, unit: 390, total: 470 };
    doc.rect(L, y, W, 22).fill("#F3F4F6");
    doc.font("Helvetica-Bold").fontSize(9).fillColor("#0B0F19")
      .text("Item", cols.desc + 6, y + 7)
      .text("Qty", cols.qty, y + 7, { width: 40, align: "right" })
      .text("Price", cols.unit, y + 7, { width: 70, align: "right" })
      .text("Amount", cols.total, y + 7, { width: R - cols.total - 6, align: "right" });
    y += 28;
    doc.font("Helvetica").fontSize(10);
    for (const it of d.items) {
      const h = Math.max(16, doc.heightOfString(it.description, { width: cols.qty - cols.desc - 16 }));
      if (y + h > 700) { doc.addPage(); y = 60; }
      doc.fillColor("#0B0F19").text(it.description, cols.desc + 6, y, { width: cols.qty - cols.desc - 16 });
      doc.text(String(it.quantity), cols.qty, y, { width: 40, align: "right" });
      doc.text(rs(it.unitPrice), cols.unit, y, { width: 70, align: "right" });
      doc.text(rs(it.lineTotal), cols.total, y, { width: R - cols.total - 6, align: "right" });
      y += h + 8;
      doc.moveTo(L, y - 4).lineTo(R, y - 4).strokeColor("#F0F1F3").stroke();
    }

    y += 8;
    const row = (label: string, value: string, bold = false) => {
      doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(bold ? 12 : 10).fillColor("#0B0F19")
        .text(label, 330, y, { width: 120, align: "right" })
        .text(value, 455, y, { width: R - 455 - 6, align: "right" });
      y += bold ? 20 : 16;
    };
    row("Subtotal", rs(d.subtotal));
    if (d.discount) row("Discount", `- ${rs(d.discount)}`);
    if (d.tax) row("Tax", rs(d.tax));
    if (d.shipping) row("Delivery", rs(d.shipping));
    row("Total", rs(d.total), true);
    row("Paid", rs(d.paid));
    row("Balance", rs(d.balance), true);

    doc.font("Helvetica").fontSize(9).fillColor("#5B6475")
      .text("100-day TechnoX warranty from the day you receive the laptop. 7-day money back for technical issues, subject to terms. Keep this invoice for warranty claims.", L, 760, { width: W, align: "center" });
    doc.end();
  });
}
