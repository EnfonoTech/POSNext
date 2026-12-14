/**
 * The payload of a checkout made while offline. It is queued in IndexedDB and
 * later posted to submit_invoice as is, so any invoice field the online submit
 * sends (useInvoice.js#submitInvoice) has to be here too.
 */
export function buildOfflineInvoice(cart, { company, customer, paymentData, editedFrom }) {
	return {
		pos_profile: cart.posProfile,
		posa_pos_opening_shift: cart.posOpeningShift,
		company,
		customer,
		// Same item transformation as the online flow
		items: cart.formatItemsForSubmission(cart.invoiceItems),
		// Bill discount (a percentage is already an amount by this point)
		discount_amount: cart.additionalDiscount || 0,
		payments: JSON.parse(JSON.stringify(cart.payments)),
		sales_team: JSON.parse(JSON.stringify(cart.salesTeam || [])),
		grand_total: cart.grandTotal,
		total_tax: cart.totalTax,
		total_discount: cart.totalDiscount,
		write_off_amount: paymentData.write_off_amount || 0,
		change_amount: paymentData.change_amount || 0,
		is_credit_sale: paymentData.is_credit_sale ? 1 : 0,
		receivable_account: paymentData.receivable_account || null,
		edited_from: editedFrom || null,
	}
}

/** Put a queued sale's bill discount back on the cart when it is edited. */
export function restoreBillDiscount(cart, invoiceData) {
	cart.additionalDiscount = invoiceData.discount_amount || 0
	cart.rebuildIncrementalCache()
}
