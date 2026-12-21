import { beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref } from "vue";
import { useSearchInput } from "./useSearchInput";

globalThis.__ = (text) => text;

function memoryStorage() {
	const data = {};
	return {
		getItem: (k) => (k in data ? data[k] : null),
		setItem: (k, v) => {
			data[k] = String(v);
		},
	};
}

function setup() {
	const itemStore = {
		searchTerm: "",
		setSearchTerm: vi.fn(),
		clearSearch: vi.fn(),
		searchByBarcode: vi.fn().mockResolvedValue(null),
	};
	const api = effectScope().run(() =>
		useSearchInput({
			itemStore,
			onItemFound: vi.fn(),
			showWarning: vi.fn(),
			isAnyDialogOpen: ref(false),
		})
	);
	const type = (value) => {
		api.searchInputRef.value = { value, focus() {} };
		api.handleSearchInput({ target: { value } });
	};
	return { api, itemStore, type };
}

describe("useSearchInput scan mode", () => {
	beforeEach(() => {
		vi.stubGlobal("localStorage", memoryStorage());
		vi.useFakeTimers();
	});

	it("is on by default", () => {
		const { api } = setup();
		expect(api.scannerEnabled.value).toBe(true);
		expect(api.autoAddEnabled.value).toBe(true);
	});

	it("stays off on this counter after the cashier turns it off", async () => {
		setup().api.toggleBarcodeScanner();
		await nextTick();
		const { api } = setup();
		expect(api.scannerEnabled.value).toBe(false);
		expect(api.autoAddEnabled.value).toBe(false);
	});

	it("does not treat a typed item name or short number as a barcode", async () => {
		const { itemStore, type } = setup();
		type("tuna");
		await vi.advanceTimersByTimeAsync(600);
		type("12345");
		await vi.advanceTimersByTimeAsync(600);
		expect(itemStore.searchByBarcode).not.toHaveBeenCalled();
	});

	it("adds a 6-digit item code without Enter", async () => {
		const { itemStore, type } = setup();
		type("001578");
		await vi.advanceTimersByTimeAsync(600);
		expect(itemStore.searchByBarcode).toHaveBeenCalledWith("001578");
	});

	it("still auto-adds a full barcode without Enter", async () => {
		const { itemStore, type } = setup();
		type("6281007012345");
		await vi.advanceTimersByTimeAsync(600);
		expect(itemStore.searchByBarcode).toHaveBeenCalledWith("6281007012345");
	});
});
