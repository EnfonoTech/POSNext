import { call } from "@/utils/apiWrapper";
import { logger } from "@/utils/logger";
import { getOfflineReceiptPayload } from "@/utils/offline/offlineReceiptCache";
import { getOfflineInvoiceByOfflineId } from "@/utils/offline/sync";
import { offlineWorker } from "@/utils/offline/workerClient";
import { printHTML as qzPrintHTML } from "@/utils/qzTray";

const log = logger.create("PrintInvoice");

const DEFAULT_PRINT_FORMAT = "POS Next Receipt";

// ============================================================================
// Shared helpers
// ============================================================================

/** Local date and time of a sale, in the format the server uses. */
export function localPostingStamp(when = new Date()) {
	const two = (n) => String(n).padStart(2, "0");
	return {
		posting_date: `${when.getFullYear()}-${two(when.getMonth() + 1)}-${two(when.getDate())}`,
		posting_time: `${two(when.getHours())}:${two(when.getMinutes())}:${two(when.getSeconds())}`,
	};
}

/**
 * Date line of the receipt. A date without a time is read as UTC midnight by
 * the browser and printed as 3:00 AM in Riyadh, so the time shows only if known.
 */
function formatReceiptDate(invoiceData) {
	const { posting_date, posting_time } = invoiceData;
	if (!posting_date) return new Date().toLocaleString();
	const time = String(posting_time || "00:00:00").split(".")[0].padStart(8, "0");
	const when = new Date(`${posting_date}T${time}`);
	if (Number.isNaN(when.getTime())) return String(posting_date);
	return posting_time ? when.toLocaleString() : when.toLocaleDateString();
}

/** Short number a cashier can read out; the full id is 48 characters long. */
function receiptNumber(invoiceData) {
	return invoiceData.is_offline ? String(invoiceData.name).slice(-8).toUpperCase() : invoiceData.name;
}

function formatCurrency(amount) {
	return Number.parseFloat(amount || 0).toFixed(2);
}

/**
 * Fall back to summing payment rows when paid_amount is not set —
 * offline invoices lack paid_amount until server submission.
 */
function derivePaidAmount(invoiceData) {
	if (invoiceData.paid_amount != null) return invoiceData.paid_amount;
	if (!Array.isArray(invoiceData.payments)) return 0;
	return invoiceData.payments.reduce((sum, p) => sum + (Number.parseFloat(p.amount) || 0), 0);
}

/** Sales Invoices not yet on the server (offline queue / local receipt id). */
export function isLocalOnlyInvoiceName(name) {
	return (
		typeof name === "string" &&
		(name.startsWith("OFFLINE-") || name.startsWith("pos_offline_"))
	);
}

/**
 * Fire-and-forget: flag the queued invoice as printed so a later edit
 * can warn the cashier a physical receipt is already in the customer's hands.
 * Silently no-ops for synced / server-side invoices.
 */
function flagOfflineInvoicePrinted(invoiceName) {
	if (!isLocalOnlyInvoiceName(invoiceName)) return;
	// Don't await — printing should never block on this bookkeeping call.
	offlineWorker.markOfflineInvoicePrinted(invoiceName).catch((err) => {
		log.warn("Failed to mark offline invoice printed:", err?.message || err);
	});
}

/**
 * Build a minimal printable receipt doc from a raw queued invoice payload
 * (the dict stored in IndexedDB invoice_queue.data). Used when sessionStorage
 * has been wiped but the invoice is still in the local queue.
 */
function receiptDocFromQueuedInvoice(offlineId, raw) {
	const items = Array.isArray(raw.items) ? raw.items : [];
	const payments = Array.isArray(raw.payments) ? raw.payments : [];
	const grandTotal = Number.parseFloat(raw.grand_total) || 0;
	const paidAmount = payments.reduce((sum, p) => sum + (Number.parseFloat(p.amount) || 0), 0);
	return {
		name: offlineId,
		doctype: "Sales Invoice",
		is_offline: true,
		pos_profile: raw.pos_profile,
		...(raw.posting_date
			? { posting_date: raw.posting_date, posting_time: raw.posting_time }
			: localPostingStamp(raw.timestamp ? new Date(raw.timestamp) : undefined)),
		company: raw.company,
		customer_name: raw.customer,
		items: items.map((item) => ({
			...item,
			quantity: item.quantity ?? item.qty,
		})),
		grand_total: grandTotal,
		total_taxes_and_charges: Number.parseFloat(raw.total_tax) || 0,
		discount_amount: Number.parseFloat(raw.total_discount) || 0,
		payments,
		paid_amount: paidAmount,
		change_amount: Number.parseFloat(raw.change_amount) || 0,
		outstanding_amount: Math.max(0, grandTotal - paidAmount),
		status: grandTotal - paidAmount < 0.01 ? "Paid" : "Unpaid",
		docstatus: 0,
	};
}

/**
 * Hydrate a local-only invoice from cache. Checks sessionStorage first
 * (fast path, survives within the tab), then falls back to IndexedDB
 * (survives page reloads while the invoice is still in the offline queue).
 * Prevents server print / get_invoice for synthetic pos_offline_* ids.
 */
export async function hydrateLocalOnlyInvoice(invoiceData) {
	if (!invoiceData?.name || !isLocalOnlyInvoiceName(invoiceData.name)) return invoiceData;
	if (invoiceData.items?.length > 0) return invoiceData;

	const cached = getOfflineReceiptPayload(invoiceData.name);
	if (cached?.items?.length > 0) return cached;

	// sessionStorage wiped (page reload) — rebuild from IndexedDB queue.
	try {
		const queued = await getOfflineInvoiceByOfflineId(invoiceData.name);
		if (queued?.items?.length > 0) {
			return receiptDocFromQueuedInvoice(invoiceData.name, queued);
		}
	} catch (err) {
		log.warn("IndexedDB hydrate fallback failed:", err?.message || err);
	}

	return invoiceData;
}

const RECEIPT_STYLES = `
	* { margin: 0; padding: 0; box-sizing: border-box; }
	body {
		font-family: 'Courier New', monospace;
		padding: 10px; width: 80mm; margin: 0; max-width: 80mm;
		font-weight: bold; color: black;
	}
	.receipt { width: 100%; }
	.header { text-align: center; margin-bottom: 20px; border-bottom: 2px dashed #000; padding-bottom: 10px; }
	.company-name { font-size: 18px; font-weight: bold; margin-bottom: 5px; }
	.invoice-info { margin-bottom: 15px; font-size: 12px; }
	.invoice-info div { display: flex; justify-content: space-between; margin-bottom: 3px; }
	.partial-status { color: #000; font-weight: bold; margin-bottom: 5px; }
	.items-table { width: 100%; margin-bottom: 15px; border-top: 1px dashed #000; border-bottom: 1px dashed #000; padding: 10px 0; }
	.item-row { margin-bottom: 10px; font-size: 12px; }
	.item-name { font-weight: bold; margin-bottom: 3px; }
	.item-details { display: flex; justify-content: space-between; font-size: 11px; }
	.item-discount { display: flex; justify-content: space-between; font-size: 10px; margin-top: 2px; }
	.item-serials { font-size: 9px; margin-top: 3px; padding: 3px 5px; border: 1px dashed #000; border-radius: 2px; }
	.item-serials-label { font-weight: bold; margin-bottom: 2px; }
	.item-serials-list { word-break: break-all; }
	.totals { margin-top: 15px; border-top: 1px dashed #000; padding-top: 10px; }
	.total-row { display: flex; justify-content: space-between; margin-bottom: 5px; font-size: 12px; }
	.grand-total { font-size: 16px; font-weight: bold; border-top: 2px solid #000; padding-top: 10px; margin-top: 10px; }
	.payments { margin-top: 15px; border-top: 1px dashed #000; padding-top: 10px; }
	.payment-row { display: flex; justify-content: space-between; margin-bottom: 3px; font-size: 11px; }
	.total-paid { font-weight: bold; border-top: 1px solid #000; padding-top: 5px; margin-top: 5px; }
	.outstanding-row {
		display: flex; justify-content: space-between; font-size: 13px; font-weight: bold;
		border: 1px solid #000; padding: 8px; margin-top: 8px; border-radius: 4px;
	}
	.offline-badge {
		text-align: center; font-size: 11px; font-weight: bold;
		border: 1px dashed #000; padding: 4px; margin-bottom: 10px;
	}
	.footer { text-align: center; margin-top: 20px; padding-top: 10px; border-top: 2px dashed #000; font-size: 11px; }
	@media print {
		@page { size: 80mm auto; margin: 0; }
		body { width: 80mm; padding: 5mm; margin: 0; }
		.no-print { display: none; }
	}
`;

/**
 * Inner receipt HTML (no shell). Used for local/offline invoices and QZ Tray.
 */
export function buildReceiptHTML(invoiceData) {
	const items = invoiceData.items || [];
	const paidAmount = derivePaidAmount(invoiceData);
	const itemsHtml = items
		.map((item) => {
			const hasDiscount =
				(item.discount_percentage && Number.parseFloat(item.discount_percentage) > 0) ||
				(item.discount_amount && Number.parseFloat(item.discount_amount) > 0);
			const isFree = item.is_free_item;
			const qty = item.quantity || item.qty || 0;
			const displayRate = item.price_list_rate || item.rate || 0;
			const subtotal = qty * displayRate;
			return `
						<div class="item-row">
							<div class="item-name">${item.item_name || item.item_code} ${isFree ? __("(FREE)") : ""}</div>
							<div class="item-details">
								<span>${qty} × ${formatCurrency(displayRate)}</span>
								<span><strong>${formatCurrency(subtotal)}</strong></span>
							</div>
							${
								hasDiscount
									? `<div class="item-discount"><span>Discount ${
											item.discount_percentage
												? `(${Number(item.discount_percentage).toFixed(
														2
												  )}%)`
												: ""
									  }</span><span>-${formatCurrency(
											item.discount_amount || 0
									  )}</span></div>`
									: ""
							}
							${
								item.serial_no
									? `<div class="item-serials"><div class="item-serials-label">${__(
											"Serial No:"
									  )}</div><div class="item-serials-list">${String(
											item.serial_no
									  ).replace(/\n/g, ", ")}</div></div>`
									: ""
							}
						</div>`;
		})
		.join("");

	return `
			<div class="receipt">
				<div class="header">
					<div class="company-name">${invoiceData.company || "FatehPOS"}</div>
					<div style="font-size: 12px;">${
						invoiceData.header ||
						(invoiceData.is_offline ? __("TEMPORARY RECEIPT") : __("TAX INVOICE"))
					}</div>
					${
						invoiceData.company_tax_id
							? `<div style="font-size: 12px;">${__("VAT No:")} ${invoiceData.company_tax_id}</div>`
							: ""
					}
				</div>

				${invoiceData.is_offline ? `<div class="offline-badge">${__(
								"OFFLINE — PENDING SYNC"
						  )}<br>${__("Tax invoice available when the internet is back")}</div>` : ""}

				<div class="invoice-info">
					<div><span>${__("Invoice #:")}</span><span><strong>${receiptNumber(
		invoiceData
	)}</strong></span></div>
					<div><span>${__("Date:")}</span><span>${formatReceiptDate(invoiceData)}</span></div>
					${
						invoiceData.customer_name || invoiceData.customer
							? `<div><span>${__("Customer:")}</span><span>${
									invoiceData.customer_name || invoiceData.customer
							  }</span></div>`
							: ""
					}
					${
						invoiceData.status === "Partly Paid" ||
						(invoiceData.outstanding_amount &&
							invoiceData.outstanding_amount > 0 &&
							invoiceData.outstanding_amount < invoiceData.grand_total)
							? `<div class="partial-status"><span>${__("Status:")}</span><span>${__(
									"PARTIAL PAYMENT"
							  )}</span></div>`
							: ""
					}
				</div>

				<div class="items-table">
					${itemsHtml}
				</div>

				<div class="totals">
					${
						invoiceData.total_taxes_and_charges &&
						invoiceData.total_taxes_and_charges > 0
							? `
					<div class="total-row"><span>${__("Subtotal:")}</span><span>${formatCurrency(
									(invoiceData.grand_total || 0) -
										(invoiceData.total_taxes_and_charges || 0)
							  )}</span></div>
					<div class="total-row"><span>${__("Tax:")}</span><span>${formatCurrency(
									invoiceData.total_taxes_and_charges
							  )}</span></div>`
							: ""
					}
					${
						invoiceData.discount_amount
							? `
					<div class="total-row" style="color: #28a745;"><span>Additional Discount${
						invoiceData.additional_discount_percentage
							? ` (${Number(invoiceData.additional_discount_percentage).toFixed(
									1
							  )}%)`
							: ""
					}:</span><span>-${formatCurrency(
									Math.abs(invoiceData.discount_amount)
							  )}</span></div>`
							: ""
					}
					<div class="total-row grand-total"><span>${__("TOTAL:")}</span><span>${formatCurrency(
		invoiceData.grand_total
	)}</span></div>
				</div>

				${
					invoiceData.payments && invoiceData.payments.length > 0
						? `
				<div class="payments">
					<div style="font-weight: bold; margin-bottom: 5px; font-size: 12px;">${__("Payments:")}</div>
					${invoiceData.payments
						.map(
							(p) =>
								`<div class="payment-row"><span>${
									p.mode_of_payment
								}:</span><span>${formatCurrency(p.amount)}</span></div>`
						)
						.join("")}
					<div class="payment-row total-paid"><span>${__("Total Paid:")}</span><span>${formatCurrency(
								paidAmount
						  )}</span></div>
					${
						invoiceData.change_amount && invoiceData.change_amount > 0
							? `<div class="payment-row" style="font-weight: bold; margin-top: 5px;"><span>${__(
									"Change:"
							  )}</span><span>${formatCurrency(
									invoiceData.change_amount
							  )}</span></div>`
							: ""
					}
					${
						invoiceData.outstanding_amount && invoiceData.outstanding_amount > 0
							? `<div class="outstanding-row"><span>${__(
									"BALANCE DUE:"
							  )}</span><span>${formatCurrency(
									invoiceData.outstanding_amount
							  )}</span></div>`
							: ""
					}
				</div>`
						: ""
				}

				<div class="footer">
					<div style="margin-bottom: 5px;">${invoiceData.footer || __("Thank you for your business!")}</div>
					${
						invoiceData.footer
							? ""
							: `<div style="font-size: 10px;">Powered by <a href="https://nexus.brainwise.me" target="_blank" style="color: #3b82f6; text-decoration: none; font-weight: 600;">BrainWise</a></div>`
					}
				</div>
			</div>`;
}

function buildReceiptDocumentHTML(invoiceData, { includeControls = false } = {}) {
	const controls = includeControls
		? `
			<div class="no-print" style="text-align: center; margin-top: 20px;">
				<button onclick="window.print()" style="padding: 10px 20px; font-size: 14px; cursor: pointer;">${__(
					"Print Receipt"
				)}</button>
				<button onclick="window.close()" style="padding: 10px 20px; font-size: 14px; cursor: pointer; margin-left: 10px;">${__(
					"Close"
				)}</button>
			</div>`
		: "";
	return `
		<!DOCTYPE html>
		<html>
		<head>
			<meta charset="UTF-8">
			<title>${__("Invoice - {0}", [invoiceData.name])}</title>
			<style>${RECEIPT_STYLES}</style>
		</head>
		<body>
			${buildReceiptHTML(invoiceData)}
			${controls}
		</body>
		</html>`;
}

/**
 * The POS Profile an invoice belongs to.
 *
 * List payloads are not full documents — `pos_next.api.invoices.get_invoices`
 * returns `items` but historically not `pos_profile`, so anything printed from
 * Invoice Management arrived with no profile and silently took the built-in
 * format. Fetch the document rather than guessing.
 */
async function profileForInvoice(invoiceData) {
	if (invoiceData?.pos_profile) return invoiceData.pos_profile;
	const name = invoiceData?.name;
	if (!name || isLocalOnlyInvoiceName(name)) return null;
	try {
		const doc = await call("pos_next.api.invoices.get_invoice", { invoice_name: name });
		return doc?.pos_profile || null;
	} catch (err) {
		log.warn("Could not resolve POS Profile for", name, err);
		return null;
	}
}

/** POS Profile -> {print_format, letter_head}, for this page session only. */
const _profilePrintCache = new Map();

/** Drop the cached POS Profile print settings (call after editing a profile). */
export function clearPrintSettingsCache() {
	_profilePrintCache.clear();
}

/**
 * Resolve print format & letterhead from a POS Profile.
 * Returns defaults when the profile lookup fails so callers always get a value.
 *
 * EVERY print path must go through this. Falling back to DEFAULT_PRINT_FORMAT
 * without asking the profile is what made silent print swap a branch's real
 * receipt — logo, Arabic and the ZATCA QR — for the plain built-in one.
 *
 * Cached per page session: a receipt prints on every sale and the profile's
 * print format effectively never changes mid-shift. `clearPrintSettingsCache()`
 * exists for the case where it does.
 */
export async function resolvePrintSettings(posProfile, printFormat, letterhead) {
	if (printFormat) return { printFormat, letterhead };

	if (posProfile) {
		if (_profilePrintCache.has(posProfile)) {
			const hit = _profilePrintCache.get(posProfile);
			return { printFormat: hit.printFormat, letterhead: letterhead || hit.letterhead };
		}
		try {
			const doc = await call("frappe.client.get", {
				doctype: "POS Profile",
				name: posProfile,
			});
			if (doc) {
				const resolved = {
					printFormat: doc.print_format || DEFAULT_PRINT_FORMAT,
					letterhead: doc.letter_head || null,
				};
				_profilePrintCache.set(posProfile, resolved);
				return { printFormat: resolved.printFormat, letterhead: letterhead || resolved.letterhead };
			}
		} catch (err) {
			log.warn("Could not fetch POS Profile print settings:", err);
		}
	}

	return { printFormat: DEFAULT_PRINT_FORMAT, letterhead };
}

// ============================================================================
// Fast printing (fetch receipt HTML only — no full /printview page load)
// ============================================================================

function printViaIframe(fullHTML) {
	return new Promise((resolve) => {
		const prev = document.getElementById("fp-print-frame");
		if (prev) prev.remove();
		const iframe = document.createElement("iframe");
		iframe.id = "fp-print-frame";
		// Off-screen but REAL size — a 0x0/hidden iframe prints a blank page in Chrome.
		iframe.style.cssText = "position:fixed;left:-10000px;top:0;width:320px;height:600px;border:0;";
		document.body.appendChild(iframe);

		let printed = false;
		const doPrint = () => {
			if (printed) return;
			printed = true;
			try {
				iframe.contentWindow.focus();
				iframe.contentWindow.print();
			} catch (e) {
				log.error("iframe print failed:", e);
			}
			setTimeout(() => iframe.remove(), 2000);
			resolve(true);
		};

		// Write via document.write (avoids srcdoc CSP quirks on Frappe pages).
		const doc = iframe.contentWindow.document;
		doc.open();
		doc.write(fullHTML);
		doc.close();

		// Wait for logo/QR images to load before printing, with a safety timeout.
		const imgs = Array.from(doc.images || []);
		if (imgs.length === 0) {
			setTimeout(doPrint, 200);
		} else {
			let pending = imgs.length;
			const one = () => { if (--pending <= 0) setTimeout(doPrint, 120); };
			imgs.forEach((img) => {
				if (img.complete) one();
				else { img.onload = one; img.onerror = one; }
			});
		}
		setTimeout(doPrint, 1800); // safety net
	});
}

/**
 * Print a receipt fast: fetch only the rendered receipt HTML (get_html_and_style)
 * instead of loading the whole /printview page. Inside the FatehPOS desktop app
 * (Tauri) it hands the HTML to the native silent printer; in a browser it prints
 * via a hidden iframe (instant; the OS dialog is suppressed under Chrome
 * --kiosk-printing). Falls back to the classic /printview window on any failure.
 */
export async function printInvoice(invoiceData, printFormat = null, letterhead = null) {
	try {
		if (!invoiceData?.name) throw new Error("Invalid invoice data");
		invoiceData = await hydrateLocalOnlyInvoice(invoiceData);
		if (isLocalOnlyInvoiceName(invoiceData.name)) {
			if (invoiceData.items?.length > 0) return printInvoiceCustom(invoiceData);
			throw new Error(
				__("This offline receipt is no longer in browser storage. Sync the invoice, then print from history.")
			);
		}

		const doctype = invoiceData.doctype || "Sales Invoice";
		// Resolve from the invoice's own POS Profile rather than assuming the
		// built-in default — callers routinely pass no format (POSSale.vue).
		const settings = await resolvePrintSettings(
			await profileForInvoice(invoiceData),
			printFormat,
			letterhead
		);
		const format = settings.printFormat;
		letterhead = settings.letterhead;

		const result = await call("frappe.www.printview.get_html_and_style", {
			doc: doctype,
			name: invoiceData.name,
			print_format: format,
			no_letterhead: letterhead ? 0 : 1,
		});
		const html = result?.html || result?.message?.html;
		const style = result?.style || result?.message?.style || "";
		if (!html) throw new Error("Empty print HTML from server");

		const fullHTML = `<!DOCTYPE html>\n<html>\n<head><meta charset="UTF-8"><style>${style}</style></head>\n<body>${html}</body>\n</html>`;
		return await printViaIframe(fullHTML);
	} catch (error) {
		log.error("Fast print failed, falling back to /printview window:", error);
		return printInvoiceViaWindow(invoiceData, printFormat, letterhead);
	}
}

// ============================================================================
// Browser printing (opens /printview in a new window)
// ============================================================================

/**
 * Open Frappe's /printview in a new browser window.
 * The page includes trigger_print=1 so the OS print dialog appears automatically.
 * Falls back to the hardcoded receipt template if the popup is blocked.
 */
async function printInvoiceViaWindow(invoiceData, printFormat = null, letterhead = null) {
	try {
		if (!invoiceData?.name) throw new Error("Invalid invoice data");

		invoiceData = await hydrateLocalOnlyInvoice(invoiceData);

		// Pending offline / local IDs are not in ERPNext — use embedded receipt HTML.
		if (isLocalOnlyInvoiceName(invoiceData.name)) {
			if (invoiceData.items?.length > 0) return printInvoiceCustom(invoiceData);
			throw new Error(
				__(
					"This offline receipt is no longer in browser storage. Sync the invoice, then print from history."
				)
			);
		}

		const doctype = invoiceData.doctype || "Sales Invoice";
		const settings = await resolvePrintSettings(
			await profileForInvoice(invoiceData),
			printFormat,
			letterhead
		);
		const format = settings.printFormat;
		letterhead = settings.letterhead;

		const params = new URLSearchParams({
			doctype,
			name: invoiceData.name,
			format,
			no_letterhead: letterhead ? 0 : 1,
			_lang: "en",
			trigger_print: 1,
			_t: Date.now(),
		});
		if (letterhead) params.append("letterhead", letterhead);

		const printWindow = window.open(`/printview?${params}`, "_blank", "width=800,height=600");
		if (!printWindow) {
			throw new Error("Popup blocked — check your browser settings.");
		}
		return true;
	} catch (error) {
		log.error("Browser print failed:", error);
		if (isLocalOnlyInvoiceName(invoiceData?.name) && !(invoiceData.items?.length > 0)) {
			throw error;
		}
		return printInvoiceCustom(invoiceData);
	}
}

/**
 * Fetch an invoice by name, resolve its POS Profile print settings,
 * then open the browser print window.
 */
export async function printInvoiceByName(invoiceName, printFormat = null, letterhead = null) {
	if (isLocalOnlyInvoiceName(invoiceName)) {
		const localDoc = await hydrateLocalOnlyInvoice({ name: invoiceName });
		if (!localDoc.items?.length) {
			throw new Error(
				__(
					"This offline receipt is no longer in browser storage. Complete checkout again or sync, then print from history."
				)
			);
		}
		const settings = await resolvePrintSettings(localDoc.pos_profile, printFormat, letterhead);
		return printInvoice(localDoc, settings.printFormat, settings.letterhead);
	}
	const invoiceDoc = await call("pos_next.api.invoices.get_invoice", {
		invoice_name: invoiceName,
	});
	if (!invoiceDoc) throw new Error("Invoice not found");

	const settings = await resolvePrintSettings(invoiceDoc.pos_profile, printFormat, letterhead);
	return printInvoice(invoiceDoc, settings.printFormat, settings.letterhead);
}

// ============================================================================
// Silent printing (QZ Tray — no browser dialog)
// ============================================================================

export async function silentPrintDoc(doctype, name, printFormat) {
	const result = await call("frappe.www.printview.get_html_and_style", {
		doc: doctype,
		name,
		print_format: printFormat,
		no_letterhead: 1,
	});

	const html = result?.html || result?.message?.html;
	const style = result?.style || result?.message?.style || "";
	if (!html) throw new Error("Failed to get print HTML from server");

	const fullHTML = `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><style>${style}</style></head>
<body>${html}</body>
</html>`;

	try {
		await qzPrintHTML(fullHTML);
	} catch (e) {
		// QZ Tray not running/available — fall back to browser print so the
		// document (e.g. EOD report at shift close) still prints instead of erroring.
		log.warn("QZ Tray unavailable — printing via browser fallback:", e);
		await printViaIframe(fullHTML);
	}
	return true;
}

/**
 * Fetch the server-rendered print HTML and send it to a thermal printer
 * via QZ Tray. Uses Frappe's get_html_and_style API which returns the
 * print format HTML + its inline styles (standard.css, print style, custom CSS).
 * Note: print.bundle.css (Bootstrap grid/tables) is NOT included — print
 * formats that rely on Bootstrap layout classes may render differently.
 * Paper size and margins are controlled by the QZ Tray config in qzTray.js.
 */
export async function silentPrintInvoice(invoiceName, printFormat = null, posProfile = null) {
	if (isLocalOnlyInvoiceName(invoiceName)) {
		const doc = await hydrateLocalOnlyInvoice({ name: invoiceName });
		if (doc.items?.length > 0) return silentPrintInvoiceFromDoc(doc);
		throw new Error(
			__(
				"This offline receipt is no longer in browser storage. Use browser print from the success dialog after checkout."
			)
		);
	}
	const { printFormat: format } = await resolvePrintSettings(posProfile, printFormat, null);

	await silentPrintDoc("Sales Invoice", invoiceName, format);
	log.info(`Silent print sent for ${invoiceName}`);
	return true;
}

/**
 * Silent-print a full invoice dict using the same HTML as the offline receipt fallback.
 */
export async function silentPrintInvoiceFromDoc(invoiceData) {
	const fullHTML = buildReceiptDocumentHTML(invoiceData, { includeControls: false });
	await qzPrintHTML(fullHTML);
	log.info(`Silent print (local receipt) for ${invoiceData?.name}`);
	flagOfflineInvoicePrinted(invoiceData?.name);
	return true;
}

/**
 * Try silent print, fall back to browser print on failure.
 * silentPrintInvoice → qzPrintHTML → connect() handles auto-reconnect
 * internally, so no separate connection logic is needed here.
 */
export async function printWithSilentFallback(invoiceData, printFormat = null) {
	invoiceData = await hydrateLocalOnlyInvoice(invoiceData);
	const invoiceName = invoiceData?.name;
	if (!invoiceName) throw new Error("Invalid invoice data — missing name");

	if (isLocalOnlyInvoiceName(invoiceName) && invoiceData.items?.length > 0) {
		try {
			await silentPrintInvoiceFromDoc(invoiceData);
			return { method: "silent", success: true };
		} catch (err) {
			log.warn("Silent local receipt failed, falling back to browser:", err?.message || err);
		}
		try {
			printInvoiceCustom(invoiceData);
			return { method: "browser", success: true };
		} catch (err) {
			log.error("Browser print for local receipt failed:", err);
			return { method: "browser", success: false };
		}
	}

	// Resolve once here so the silent attempt and the browser fallback render the
	// SAME format. Previously the silent path took DEFAULT_PRINT_FORMAT while the
	// fallback resolved the profile's, so which receipt a customer got depended on
	// whether QZ Tray happened to be connected.
	const posProfile = await profileForInvoice(invoiceData);
	const { printFormat: format } = await resolvePrintSettings(posProfile, printFormat, null);

	try {
		await silentPrintInvoice(invoiceName, format, posProfile);
		return { method: "silent", success: true };
	} catch (err) {
		log.warn("Silent print failed, falling back to browser:", err?.message || err);
	}

	try {
		await printInvoiceByName(invoiceName, format);
		return { method: "browser", success: true };
	} catch (err) {
		log.error("Browser print fallback also failed:", err);
		return { method: "browser", success: false };
	}
}

// ============================================================================
// Hardcoded receipt fallback (used only when /printview popup is blocked)
// ============================================================================

/**
 * Renders the receipt locally in a popup window. Used offline, for pending
 * local-only invoices, and as the fallback when /printview is unavailable.
 */
export function printInvoiceCustom(invoiceData) {
	const printWindow = window.open("", "_blank", "width=350,height=600");
	if (!printWindow) {
		log.error("Cannot open print window — popup blocked.");
		throw new Error(__("Popup blocked — check your browser settings."));
	}

	const printContent = buildReceiptDocumentHTML(invoiceData, { includeControls: true });

	printWindow.document.write(printContent);
	printWindow.document.close();
	printWindow.onload = () => {
		setTimeout(() => printWindow.print(), 250);
	};
	flagOfflineInvoicePrinted(invoiceData?.name);
	return true;
}
