// @vitest-environment jsdom
import { createPinia, setActivePinia } from "pinia"
import { beforeEach, describe, expect, it, vi } from "vitest"

let answer
const call = vi.fn(() => new Promise((resolve) => { answer = resolve }))

vi.mock("@/utils/apiWrapper", () => ({ call }))
vi.mock("@/utils/offline/workerClient", () => ({
	offlineWorker: { updateStockQuantities: vi.fn(async () => {}) },
}))

const { useStockStore } = await import("../stock")

describe("stock refresh after a sale", () => {
	beforeEach(() => {
		setActivePinia(createPinia())
	})

	it("keeps what the cashier adds to the next bill while the refresh is running", async () => {
		const store = useStockStore()
		store.init([{ item_code: "A", actual_qty: 10 }])
		store.reserve([])

		const running = store.refresh(["A"], "Shop")
		store.reserve([{ item_code: "A", quantity: 3 }])
		answer([{ item_code: "A", actual_qty: 9, warehouse: "Shop" }])
		await running

		expect(store.getStockInfo("A")).toMatchObject({ server: 9, reserved: 3, display: 6 })
	})

	it("does not bring back items the cashier removed while the refresh is running", async () => {
		const store = useStockStore()
		store.init([{ item_code: "A", actual_qty: 10 }])
		store.reserve([{ item_code: "A", quantity: 2 }])

		const running = store.refresh(["A"], "Shop")
		store.reserve([])
		answer([{ item_code: "A", actual_qty: 8, warehouse: "Shop" }])
		await running

		expect(store.getStockInfo("A")).toMatchObject({ server: 8, reserved: 0, display: 8 })
	})
})
