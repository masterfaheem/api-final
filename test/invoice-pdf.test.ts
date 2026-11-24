import { describe, it, expect } from "vitest";
import { buildInvoicePdf } from "../src/lib/invoicePdf.js";

describe("invoice PDF (client 22 Nov)", () => {
  it("builds a real PDF with the invoice number", async () => {
    const buf = await buildInvoicePdf({
      invoiceNumber: "TX-INV-000123", invoiceDate: "2026-11-22", orderNumber: "SO-2026-0042",
      customerName: "Test Customer", customerPhone: "03001234567",
      items: [{ description: "Dell Latitude 7400 Core i5 8th Gen 16GB 256GB", quantity: 1, unitPrice: 51999, lineTotal: 51999 }],
      subtotal: 51999, discount: 0, tax: 0, shipping: 500, total: 52499, paid: 52499, balance: 0,
      shop: { name: "Techno X Laptops", address: "Gulberg II, Lahore", phone: "0322-4350505" },
    });
    expect(buf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(buf.length).toBeGreaterThan(1500);
  });
});
