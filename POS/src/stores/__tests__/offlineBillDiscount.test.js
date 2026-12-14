/**
 * A sale queued offline must carry the same bill discount as one submitted online.
 * @vitest-environment jsdom
 */
import { createPinia, setActivePinia } from "pinia"
import { beforeEach, describe, expect, it, vi } from "vitest"

const server = vi.hoisted(() => {
	globalThis.__ = (s) => s
	return { drafts: [] }
})
vi.mock("frappe-ui", () => ({
	call: vi.fn(),
	createResource: ({ url }) => ({
		submit: vi.fn(async (params) => {
			if (url.endsWith(".update_invoice")) {
				server.drafts.push(params.data)
				return { name: "SINV-1" }
			}
			return { name: "SINV-1" }
		}),
		reload: vi.fn(),
		fetch: vi.fn(),
	}),
}))
vi.mock("@/composables/useToast", () => ({
	useToast: () => ({
		showSuccess: vi.fn(),
		showError: vi.fn(),
		showWarning: vi.fn(),
		showInfo: vi.fn(),
	}),
}))
vi.mock("@/utils/offline", () => ({
	isOffline: () => false,
	getCachedItem: vi.fn(),
}))
vi.mock("@/stores/posSettings", () => ({
	usePOSSettingsStore: () => ({ shouldEnforceStockValidation: () => false }),
}))

const { usePOSCartStore } = await import("../posCart")
const { buildOfflineInvoice, restoreBillDiscount } = await import("@/utils/offlineInvoice")

const tv = {
	item_code: "TV",
	item_name: "TV",
	rate: 1000,
	price_list_rate: 1000,
	uom: "Nos",
	stock_uom: "Nos",
	conversion_factor: 1,
}

describe("bill discount on an offline-queued sale", () => {
	let cart
	beforeEach(() => {
		setActivePinia(createPinia())
		cart = usePOSCartStore()
		cart.posProfile = "POS-1"
		cart.customer = "CUST-1"
		cart.addItem({ ...tv })
		server.drafts = []
	})

	async function payloads() {
		const offline = buildOfflineInvoice(cart, {
			company: "Co",
			customer: "CUST-1",
			paymentData: {},
		})
		await cart.submitInvoice()
		return { offline, online: server.drafts[0] }
	}

	// PaymentDialog turns a percentage into an amount before it reaches the cart,
	// so both modes travel as discount_amount.
	it.each([
		["amount", 150],
		["percentage (10% of 1000)", (1000 * 10) / 100],
	])("sends the same discount offline as online: %s", async (_mode, amount) => {
		cart.additionalDiscount = amount
		const { offline, online } = await payloads()
		expect(online.discount_amount).toBe(amount)
		expect(offline.discount_amount).toBe(online.discount_amount)
	})

	it("keeps the discount when a queued sale is edited", async () => {
		cart.additionalDiscount = 150
		const { offline } = await payloads()
		cart.clearCart()
		cart.addItem({ ...tv })

		restoreBillDiscount(cart, offline)

		expect(cart.additionalDiscount).toBe(150)
		expect(cart.grandTotal).toBe(850)
	})

	it("sends zero when there is no bill discount", async () => {
		const { offline, online } = await payloads()
		expect(offline.discount_amount).toBe(online.discount_amount)
	})
})
