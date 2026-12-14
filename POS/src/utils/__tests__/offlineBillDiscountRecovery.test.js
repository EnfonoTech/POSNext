/**
 * Sales queued before discount_amount was stored still carry total_discount
 * (line discounts + bill discount), so the bill discount can be recovered.
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => {
	globalThis.__ = (s) => s
	return { queue: [], submitted: [] }
})
vi.mock("@/utils/apiWrapper", () => ({
	call: vi.fn(async (method, args) => {
		if (method.endsWith(".submit_invoice")) {
			state.submitted.push(JSON.parse(args.data).invoice)
			return { name: "SINV-1" }
		}
		return { synced: false }
	}),
}))
vi.mock("@/utils/offline/db", () => ({
	db: {
		invoice_queue: {
			filter: () => ({
				toArray: async () => state.queue,
				delete: async () => 0,
			}),
			update: async () => 1,
		},
	},
	getSetting: vi.fn(),
	setSetting: vi.fn(),
}))
vi.mock("@/utils/offline/offlineState", () => ({
	offlineState: { isOffline: false, setServerOnline: vi.fn() },
}))

const { syncOfflineInvoices } = await import("@/utils/offline/sync")
const { billDiscountOf } = await import("@/utils/offlineInvoice")

const line = (discount_amount) => ({ item_code: "TV", qty: 1, discount_amount })

describe("bill discount of a queued sale", () => {
	beforeEach(() => {
		state.submitted = []
	})

	it.each([
		["only a bill discount", { total_discount: 150, items: [line(0)] }, 150],
		[
			"bill and line discounts",
			{ total_discount: 180.3, items: [line(10.1), line(20.2)] },
			150,
		],
		[
			"only line discounts, float noise",
			{ total_discount: 0.3, items: [line(0.1), line(0.2)] },
			0,
		],
		["totals below the line sum", { total_discount: 5, items: [line(10)] }, 0],
		["no total stored", { items: [line(0)] }, 0],
		[
			"discount_amount already stored",
			{ discount_amount: 40, total_discount: 999, items: [line(0)] },
			40,
		],
		[
			"discount_amount stored as zero",
			{ discount_amount: 0, total_discount: 999, items: [line(0)] },
			0,
		],
	])("%s", (_case, data, expected) => {
		expect(billDiscountOf(data)).toBe(expected)
	})

	it("is sent when an old queued sale syncs", async () => {
		state.queue = [
			{
				id: 1,
				offline_id: "pos_offline_1",
				data: { total_discount: 160, items: [line(10)] },
			},
		]

		await syncOfflineInvoices()

		expect(state.submitted[0].discount_amount).toBe(150)
	})
})
