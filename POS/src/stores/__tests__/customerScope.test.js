import { beforeEach, describe, expect, it, vi } from "vitest"
import { createPinia, setActivePinia } from "pinia"
import { useCustomerSearchStore } from "@/stores/customerSearch"

const server = vi.hoisted(() => ({ scope: "", list: [], since: [] }))
const cache = vi.hoisted(() => new Map())

vi.mock("@/utils/apiWrapper", () => ({
	call: vi.fn(async (method, args) => {
		if (method.endsWith("get_customer_scope")) {
			if (server.scope === null) throw new Error("network")
			return server.scope
		}
		server.since.push(args.modified_since)
		return args.modified_since ? [] : server.list
	}),
}))
vi.mock("@/utils/offline", () => ({ isOffline: () => false }))
vi.mock("@/utils/offline/workerClient", () => ({
	offlineWorker: {
		searchCachedCustomers: async () => [...cache.values()],
		cacheCustomers: async (rows) => rows.forEach((row) => cache.set(row.name, row)),
		deleteCustomers: async (names) => names.forEach((name) => cache.delete(name)),
	},
}))
vi.mock("@/composables/useRealtimeCustomers", () => ({
	useRealtimeCustomers: () => ({ onCustomerUpdate: () => () => {} }),
}))

const row = (name) => ({ name, customer_name: name, disabled: 0 })

// a page load: a new store over the same IndexedDB cache and localStorage
async function load(till = "Till 1") {
	setActivePinia(createPinia())
	const store = useCustomerSearchStore()
	await store.loadAllCustomers(till)
	return store.allCustomers.map((c) => c.name).sort()
}

describe("cached customer list and the till's customer groups", () => {
	beforeEach(() => {
		cache.clear()
		localStorage.clear()
		Object.assign(server, { scope: "", list: [row("Anna"), row("Ben")], since: [] })
	})

	it("keeps the delta sync while nothing changed", async () => {
		await load()
		expect(await load()).toEqual(["Anna", "Ben"])
		expect(server.since[1]).toBeTruthy()
	})

	it("rebuilds after a reload when a restriction is switched on or off", async () => {
		await load()
		Object.assign(server, { scope: "retail", list: [row("Anna")] })
		expect(await load()).toEqual(["Anna"])
		expect([...cache.keys()]).toEqual(["Anna"])

		Object.assign(server, { scope: "", list: [row("Anna"), row("Ben")] })
		expect(await load()).toEqual(["Anna", "Ben"])
	})

	it("empties the list when the new groups hold nobody", async () => {
		await load()
		Object.assign(server, { scope: "empty", list: [] })
		expect(await load()).toEqual([])
	})

	it("keeps the cache when the scope cannot be read", async () => {
		server.scope = "retail"
		await load()
		server.scope = null
		expect(await load()).toEqual(["Anna", "Ben"])
		expect(server.since[1]).toBeTruthy()
	})

	it("checks again for another till in the same page", async () => {
		setActivePinia(createPinia())
		const store = useCustomerSearchStore()
		await store.loadAllCustomers("Till 1")
		Object.assign(server, { scope: "retail", list: [row("Anna")] })
		await store.loadAllCustomers("Till 2")
		expect(store.allCustomers.map((c) => c.name)).toEqual(["Anna"])
	})
})
