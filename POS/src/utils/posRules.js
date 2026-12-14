/**
 * Till rules published by another app (bootstrap `pos_rules`, hooks key pos_rules_bootstrap).
 * The server enforces them; this is what the till needs to ask for approval or refuse early.
 */

const CACHE_KEY = "pos_rules"
const PRICE_ACTION = "Sell Below Minimum Price"

/** Keep the rules for a till reloaded without a connection. */
export function rememberRules(rules) {
	if (rules && "minimum_price" in rules) localStorage.setItem(CACHE_KEY, JSON.stringify(rules))
}

/** The loaded rules, else the last ones kept. */
export function tillRules(loaded) {
	if (loaded && "minimum_price" in loaded) return loaded
	try {
		return JSON.parse(localStorage.getItem(CACHE_KEY)) || {}
	} catch {
		return {}
	}
}

/** Device time as the site-local "YYYY-MM-DD HH:mm:ss" the server reads (no zone). */
export function siteTime(date = new Date()) {
	const two = (n) => String(n).padStart(2, "0")
	const day = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`
	return `${day} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`
}

/**
 * The share the invoice discount takes off every line, as ERPNext distributes it.
 * The till's grand total never holds "Actual" or "On Item Quantity" charges (they are not
 * discounted), so none is taken out of the base here.
 */
export function offlineDiscountRatio({ discount, applyOn = "Grand Total", grandTotal, items }) {
	if (!discount) return 0
	const base =
		applyOn === "Net Total"
			? items.reduce((sum, item) => sum + (Number(item.amount) || 0), 0)
			: (Number(grandTotal) || 0) + discount
	return base > 0 ? discount / base : 0
}

/**
 * Item codes sold below the minimum per stock unit.
 * items: rows as sent to the server (rate after line discount).
 */
export function offlineBreaches(items, discountRatio, minPrices, conversionRate = 1) {
	const below = items.filter((item) => {
		const minimum = minPrices?.[item.item_code]
		if (!minimum) return false
		const perPiece =
			((Number(item.rate) || 0) * (1 - discountRatio) * conversionRate) /
			(Number(item.conversion_factor) || 1)
		return Math.round((minimum - perPiece) * 100) > 0
	})
	return [...new Set(below.map((item) => item.item_code))]
}

/**
 * Ask for approval of the lines the server finds below minimum, before the draft is saved.
 * A new request every time: a grant is never kept for a retry or a changed cart.
 * A preview that fails asks nothing ({token: null}).
 * @returns {Promise<{token: string|null}|null>} null when the cashier cancelled.
 */
export async function approvePrice(invoice, { rules, call, requireAuthorization, label }) {
	if (!rules?.minimum_price) return { token: null }

	let response
	try {
		response = await call("fateh_erp_v2.pos_rules.api.preview", {
			invoice: JSON.stringify(invoice),
		})
	} catch (error) {
		// Never block payment on the preview: the server refuses a real breach at submit,
		// and the retry after that refusal previews again.
		console.warn("Minimum price preview failed:", error)
		return { token: null }
	}
	const { lines, shortfall } = response?.message || response || {}
	if (!lines?.length) return { token: null }

	const grant = await requireAuthorization(PRICE_ACTION, {
		pos_profile: invoice.pos_profile,
		lines,
		shortfall,
		actionLabel: label,
	})
	return grant ? { token: grant.grant_token } : null
}
