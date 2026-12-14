import { retryAfterRefusal } from "@/utils/authorizationError"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
	approvePrice,
	offlineBreaches,
	offlineDiscountRatio,
	rememberRules,
	siteTime,
	tillRules,
} from "@/utils/posRules"

describe("offlineBreaches", () => {
	it("flags a piece below minimum and converts cartons", () => {
		const min = { SOAP: 43 }
		expect(offlineBreaches([{ item_code: "SOAP", rate: 42, conversion_factor: 1 }], 0, min)).toEqual(["SOAP"])
		expect(offlineBreaches([{ item_code: "SOAP", rate: 1800, conversion_factor: 40 }], 0, min)).toEqual([])
		expect(offlineBreaches([{ item_code: "SOAP", rate: 46, conversion_factor: 1 }], 0.1, min)).toEqual(["SOAP"])
		expect(offlineBreaches([{ item_code: "PEN", rate: 1, conversion_factor: 1 }], 0, min)).toEqual([])
	})

	it("judges a free line, names an item once and ignores float noise", () => {
		const free = { item_code: "SOAP", rate: 0 }
		expect(offlineBreaches([free, free], 0, { SOAP: 43 })).toEqual(["SOAP"])
		expect(offlineBreaches([{ item_code: "SOAP", rate: 42.999 }], 0, { SOAP: 43 })).toEqual([])
		expect(offlineBreaches([free], 0, undefined)).toEqual([])
	})

	it("compares in company currency", () => {
		const row = [{ item_code: "SOAP", rate: 12 }]
		expect(offlineBreaches(row, 0, { SOAP: 43 }, 3.75)).toEqual([])
		expect(offlineBreaches(row, 0, { SOAP: 46 }, 3.75)).toEqual(["SOAP"])
	})
})

describe("offlineDiscountRatio", () => {
	const items = [{ amount: 60 }, { amount: 40 }]

	it("takes the grand total before the discount as base", () => {
		expect(offlineDiscountRatio({ discount: 11.5, grandTotal: 103.5, items })).toBeCloseTo(0.1)
	})

	it("takes the net total on Net Total", () => {
		const ratio = offlineDiscountRatio({ discount: 10, applyOn: "Net Total", grandTotal: 103.5, items })
		expect(ratio).toBeCloseTo(0.1)
	})

	it("is 0 without a discount or a base", () => {
		expect(offlineDiscountRatio({ discount: 0, grandTotal: 100, items })).toBe(0)
		expect(offlineDiscountRatio({ discount: 5, applyOn: "Net Total", grandTotal: 0, items: [] })).toBe(0)
	})
})

describe("siteTime", () => {
	it("is local YYYY-MM-DD HH:mm:ss without a zone", () => {
		expect(siteTime(new Date(2026, 0, 5, 1, 2, 3))).toBe("2026-01-05 01:02:03")
	})
})

describe("till rules cache", () => {
	const rules = { minimum_price: 1, min_prices: { SOAP: 43 } }

	beforeEach(() => localStorage.clear())

	it("keeps the last loaded rules for a till opened offline", () => {
		rememberRules(rules)
		expect(tillRules(undefined)).toEqual(rules)
		rememberRules({}) // no rules app answered: keep what is known
		expect(tillRules({})).toEqual(rules)
	})

	it("prefers the loaded rules, including switched off", () => {
		rememberRules(rules)
		expect(tillRules({ minimum_price: 0, min_prices: {} }).minimum_price).toBe(0)
	})
})

describe("approvePrice", () => {
	const cart = { pos_profile: "Till 1", items: [{ item_code: "SOAP" }] }
	const lines = [{ item_code: "SOAP", stock_qty: 2, shortfall: 1 }]
	const rules = { minimum_price: 1 }

	it("asks nothing while the rule is off", async () => {
		const call = vi.fn()
		expect(await approvePrice(cart, { rules: {}, call })).toEqual({ token: null })
		expect(call).not.toHaveBeenCalled()
	})

	it("asks no approval for a cart at or above minimum", async () => {
		const requireAuthorization = vi.fn()
		const call = vi.fn().mockResolvedValue({ lines: [], shortfall: 0 })
		expect(await approvePrice(cart, { rules, call, requireAuthorization })).toEqual({ token: null })
		expect(requireAuthorization).not.toHaveBeenCalled()
	})

	it("previews the cart and passes the lines unchanged, asking again each time", async () => {
		const call = vi.fn().mockResolvedValue({ lines, shortfall: 1 })
		const requireAuthorization = vi.fn().mockResolvedValue({ grant_token: "abc" })
		const deps = { rules, call, requireAuthorization }

		expect(await approvePrice(cart, deps)).toEqual({ token: "abc" })
		await approvePrice(cart, deps)

		expect(call).toHaveBeenCalledWith("fateh_erp_v2.pos_rules.api.preview", {
			invoice: JSON.stringify(cart),
		})
		expect(requireAuthorization).toHaveBeenCalledTimes(2)
		const [action, context] = requireAuthorization.mock.calls[0]
		expect(action).toBe("Sell Below Minimum Price")
		expect(context.pos_profile).toBe("Till 1")
		expect(context.lines).toBe(lines)
		expect(context.shortfall).toBe(1)
	})

	// The server is the judge: a preview that cannot be had never blocks a sale
	it("lets the sale continue without a token when the preview fails", async () => {
		const call = vi.fn().mockRejectedValue(new Error("Network Error"))
		const requireAuthorization = vi.fn()
		expect(await approvePrice(cart, { rules, call, requireAuthorization })).toEqual({ token: null })
		expect(requireAuthorization).not.toHaveBeenCalled()
	})

	it("asks for the PIN on the retry after the server refuses a sale whose preview failed", async () => {
		const call = vi.fn().mockRejectedValueOnce(new Error("Network Error"))
		call.mockResolvedValue({ lines, shortfall: 1 })
		const requireAuthorization = vi.fn().mockResolvedValue({ grant_token: "abc" })
		const submit = vi.fn(async (token) => {
			if (!token) throw { exc_type: "AuthorizationRequiredError" }
			return token
		})
		const attempt = async () =>
			submit((await approvePrice(cart, { rules, call, requireAuthorization })).token)

		expect(await retryAfterRefusal(attempt, vi.fn())).toBe("abc")
		expect(requireAuthorization).toHaveBeenCalledTimes(1)
		expect(submit).toHaveBeenCalledTimes(2)
	})

	it("tries only twice when the preview keeps failing and the server keeps refusing", async () => {
		const call = vi.fn().mockRejectedValue(new Error("Network Error"))
		const refusal = { exc_type: "AuthorizationRequiredError" }
		const submit = vi.fn().mockRejectedValue(refusal)
		const attempt = async () => {
			await approvePrice(cart, { rules, call })
			return submit()
		}

		await expect(retryAfterRefusal(attempt, vi.fn())).rejects.toBe(refusal)
		expect(submit).toHaveBeenCalledTimes(2)
	})

	it("returns null when the supervisor dialog is cancelled", async () => {
		const call = vi.fn().mockResolvedValue({ lines, shortfall: 1 })
		const requireAuthorization = vi.fn().mockResolvedValue(null)
		expect(await approvePrice(cart, { rules, call, requireAuthorization })).toBeNull()
	})
})
