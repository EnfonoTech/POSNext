/**
 * With auto-add on, the till looks up what is in the search box 500 ms after the last key. A name typed by hand
 * must not be cut into pieces by that ("N", "es", "caf", "e"), and a scan must still go straight to the cart.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reactive } from "vue";
import { useSearchInput } from "@/composables/useSearchInput";

globalThis.__ = (s, args) => s.replace(/{(\d+)}/g, (_, n) => args?.[n] ?? _);

const chipsy = { item_code: "CHIPSY", item_name: "شيبسي" };
const lays = { item_code: "LAYS", item_name: "ليز" };

function setup({ results = [chipsy], barcodeItem = null } = {}) {
	const itemStore = reactive({
		searchTerm: "",
		filteredItems: [],
		setSearchTerm: vi.fn((t) => {
			itemStore.searchTerm = t;
			itemStore.filteredItems = t ? results : [];
		}),
		clearSearch: vi.fn(() => {
			itemStore.searchTerm = "";
			itemStore.filteredItems = [];
		}),
		searchByBarcode: vi.fn(async () => barcodeItem),
	});
	const onItemFound = vi.fn(() => true);
	const showWarning = vi.fn();
	const search = useSearchInput({ itemStore, onItemFound, showWarning, isAnyDialogOpen: { value: false } });
	const input = document.createElement("input");
	document.body.appendChild(input);
	search.searchInputRef.value = input;
	const type = (text) => {
		input.value = text;
		search.handleSearchInput({ target: input });
	};
	const press = (key) => search.handleKeyDown(new KeyboardEvent("keydown", { key }));
	return { itemStore, onItemFound, showWarning, search, input, type, press };
}

describe("useSearchInput with auto-add on: typing is not scanning", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	// Types onto whatever is in the box, one key every `gap` ms
	async function keys({ input, search }, text, gap) {
		for (const ch of text) {
			await vi.advanceTimersByTimeAsync(gap);
			input.value += ch;
			search.handleSearchInput({ target: input });
		}
	}
	function till(options) {
		localStorage.clear(); // the till remembers the scanner button
		const t = setup(options);
		t.search.toggleAutoAdd();
		return t;
	}

	it("leaves a name typed by hand in the box, however slowly", async () => {
		const t = till({ results: [chipsy, lays] });
		await keys(t, "N", 0);
		await keys(t, "escafe", 700);
		await vi.advanceTimersByTimeAsync(5000);
		expect(t.input.value).toBe("Nescafe");
		expect(t.itemStore.searchTerm).toBe("Nescafe");
		expect(t.itemStore.searchByBarcode).not.toHaveBeenCalled();
		expect(t.showWarning).not.toHaveBeenCalled();
	});

	it("does the same for a quick typist and for Arabic", async () => {
		for (const name of ["Nescafe", "نسكافيه"]) {
			const t = till();
			await keys(t, name, 90);
			await vi.advanceTimersByTimeAsync(5000);
			expect(t.input.value).toBe(name);
			expect(t.itemStore.searchByBarcode).not.toHaveBeenCalled();
		}
	});

	it("still adds a scan from a scanner that sends no Enter", async () => {
		for (const code of ["6281007055284", "D2-270-ABC"]) {
			const t = till({ barcodeItem: lays });
			await keys(t, code, 15);
			await vi.advanceTimersByTimeAsync(600);
			expect(t.itemStore.searchByBarcode).toHaveBeenCalledWith(code);
			expect(t.onItemFound).toHaveBeenCalledWith(lays, true);
			expect(t.input.value).toBe("");
		}
	});

	it("still adds a scan that lands in the box in one go", async () => {
		const t = till({ barcodeItem: lays });
		t.type("D2-270-ABC");
		await vi.advanceTimersByTimeAsync(600);
		expect(t.itemStore.searchByBarcode).toHaveBeenCalledWith("D2-270-ABC");
	});

	it("still looks up a short number typed by hand", async () => {
		const t = till({ barcodeItem: lays });
		await keys(t, "391", 200);
		await vi.advanceTimersByTimeAsync(600);
		expect(t.itemStore.searchByBarcode).toHaveBeenCalledWith("391");
	});

	it("takes only the scanned part when a scan follows a typed name", async () => {
		for (const [enter, gap] of [[false, 15], [true, 15], [false, 55], [true, 55], [false, 140], [true, 140]]) {
			const t = till();
			t.itemStore.searchByBarcode.mockImplementation(async (code) => (code === "796648174158" ? lays : null));
			await keys(t, "Nova", 150);
			await vi.advanceTimersByTimeAsync(2000);
			await keys(t, "796648174158", gap);
			if (enter) t.press("Enter");
			await vi.advanceTimersByTimeAsync(600);
			expect(t.onItemFound.mock.calls).toEqual([[lays, true]]);
			expect(t.showWarning).not.toHaveBeenCalled();
			expect(t.input.value).toBe("");
		}
	});

	it("reads two scans in a row that start with the same digits", async () => {
		const t = till({ barcodeItem: lays });
		await keys(t, "6281007055284", 15);
		await vi.advanceTimersByTimeAsync(600);
		await keys(t, "6281007055284", 15);
		t.press("Enter");
		await vi.advanceTimersByTimeAsync(600);
		expect(t.itemStore.searchByBarcode.mock.calls).toEqual([["6281007055284"], ["6281007055284"]]);
	});

	it("takes only the scan after a name search was put back in the box", async () => {
		const t = till({ results: [chipsy, lays] });
		t.itemStore.searchByBarcode.mockImplementation(async (code) => (code === "6281007055284" ? lays : null));
		await keys(t, "chips", 150);
		t.press("Enter");
		await vi.advanceTimersByTimeAsync(100);
		expect(t.input.value).toBe("chips");
		await keys(t, "6281007055284", 15);
		t.press("Enter");
		await vi.advanceTimersByTimeAsync(100);
		expect(t.onItemFound.mock.calls).toEqual([[lays, true]]);
	});

	it("reads the whole code when a slow scanner pauses inside it", async () => {
		for (const [start, end] of [["62810", "07055284"], ["D2-2", "70-ABC-9"]]) {
			const t = till({ barcodeItem: lays });
			await keys(t, start, 15);
			await vi.advanceTimersByTimeAsync(120);
			await keys(t, end, 15);
			t.press("Enter");
			await vi.advanceTimersByTimeAsync(600);
			expect(t.itemStore.searchByBarcode.mock.calls).toEqual([[start + end]]);
		}
	});

	it("adds the single visible result when Enter follows a typed name", async () => {
		const t = till();
		await keys(t, "Nescafe", 150);
		t.press("Enter");
		await vi.advanceTimersByTimeAsync(100);
		expect(t.onItemFound).toHaveBeenCalledWith(chipsy, false);
	});
});
