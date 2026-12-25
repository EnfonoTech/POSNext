import { describe, expect, it, vi } from "vitest";

vi.mock("@/utils/apiWrapper", () => ({ call: vi.fn() }));
vi.mock("@/utils/qzTray", () => ({ printHTML: vi.fn() }));
vi.mock("@/utils/offline/sync", () => ({ getOfflineInvoiceByOfflineId: vi.fn() }));
vi.mock("@/utils/offline/workerClient", () => ({ offlineWorker: {} }));
globalThis.__ = (s) => s;

const { buildReceiptHTML, localPostingStamp } = await import("./printInvoice");

const offlineBill = {
	name: "pos_offline_bb1b8ec3-a3eb-475f-96fb-f36d5666dbad",
	is_offline: true,
	company: "Test Company",
	company_tax_id: "300000000000003",
	...localPostingStamp(new Date(2026, 11, 25, 20, 9, 13)),
	items: [{ item_name: "JUICE", qty: 1, rate: 9.5 }],
	grand_total: 9.5,
	total_taxes_and_charges: 1.24,
};

describe("offline receipt", () => {
	const html = buildReceiptHTML(offlineBill);
	it("is not called a tax invoice, as it has no QR code", () => {
		expect(html).toContain("TEMPORARY RECEIPT");
		expect(html).not.toContain("TAX INVOICE");
	});
	it("shows the VAT number, a short number and the real time of the sale", () => {
		expect(html).toContain("300000000000003");
		expect(html).toContain("5666DBAD");
		expect(html).not.toContain("pos_offline_");
		expect(html).toContain(new Date(2026, 11, 25, 20, 9, 13).toLocaleString());
	});
});

describe("receipt of a bill from the server", () => {
	it("stays a tax invoice with its full number and shows no invented time", () => {
		const html = buildReceiptHTML({ name: "SM-INV-00049", posting_date: "2026-12-21", items: [] });
		expect(html).toContain("TAX INVOICE");
		expect(html).toContain("SM-INV-00049");
		expect(html).toContain(new Date(2026, 11, 21).toLocaleDateString());
		expect(html).not.toMatch(/\d:\d\d/);
	});
});
