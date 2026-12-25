/**
 * A USB barcode scanner is a keyboard: its keys go to whatever has focus. These tests pin that, with the
 * scanner button on, a scan reaches the search box after a print or a closed dialog took the focus away,
 * and that the button survives a page refresh.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, ref } from "vue";
import { useSearchInput } from "@/composables/useSearchInput";

globalThis.__ = (s) => s;
const KEY = "pos_next_barcode_scanner:cashier@test";

let app;
let api;
let dialogOpen;
let button;
let qty;
let onByDefault;

function mountTill() {
	const itemStore = {
		searchTerm: "",
		filteredItems: [],
		setSearchTerm: vi.fn(),
		clearSearch: vi.fn(),
		searchByBarcode: vi.fn(),
	};
	const root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp(
		defineComponent({
			setup() {
				api = useSearchInput({
					itemStore,
					onItemFound: vi.fn(),
					showWarning: vi.fn(),
					isAnyDialogOpen: dialogOpen,
					user: "cashier@test",
					scannerOnByDefault: onByDefault,
				});
				return () => h("input", { id: "item-search", ref: api.searchInputRef });
			},
		})
	);
	app.mount(root);
}

const press = (el, key, extra = {}) =>
	el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra }));
const focused = () => document.activeElement?.id;

beforeEach(() => {
	localStorage.clear();
	document.body.innerHTML = '<button id="checkout"></button><input id="qty">';
	button = document.getElementById("checkout");
	qty = document.getElementById("qty");
	dialogOpen = ref(false);
	onByDefault = ref(false);
	mountTill();
});

afterEach(() => app.unmount());

describe("scanner on, focus lost", () => {
	beforeEach(async () => {
		api.toggleBarcodeScanner();
		await nextTick();
	});

	it("takes the first scanned character when nothing has focus (after a print)", () => {
		document.activeElement.blur();
		press(document.body, "6");
		expect(focused()).toBe("item-search");
	});

	it("takes it from a button (a closed dialog gives the focus back to Checkout)", () => {
		button.focus();
		press(button, "6");
		expect(focused()).toBe("item-search");
	});

	it("leaves a field the cashier is typing in alone", () => {
		qty.focus();
		press(qty, "6");
		expect(focused()).toBe("qty");
	});

	it("leaves the focus alone while a dialog is open", () => {
		dialogOpen.value = true;
		button.focus();
		press(button, "6");
		expect(focused()).toBe("checkout");
	});

	it("leaves shortcuts, Enter and Space alone", () => {
		button.focus();
		press(button, "p", { ctrlKey: true });
		press(button, "Enter");
		press(button, " ");
		press(button, "F8");
		expect(focused()).toBe("checkout");
	});
});

it("does nothing while the scanner button is off", () => {
	button.focus();
	press(button, "6");
	expect(focused()).toBe("checkout");
});

it("stops listening after unmount", () => {
	api.toggleBarcodeScanner();
	const input = document.getElementById("item-search");
	const spy = vi.spyOn(input, "focus");
	app.unmount();
	button.focus();
	press(button, "6");
	expect(spy).not.toHaveBeenCalled();
	mountTill();
});

describe("scanner button after a refresh", () => {
	it("stays on when it was on", () => {
		api.toggleBarcodeScanner();
		app.unmount();
		mountTill();
		expect(api.scannerEnabled.value).toBe(true);
		expect(api.autoAddEnabled.value).toBe(true);
	});

	it("stays off when it was switched off", () => {
		localStorage.setItem(KEY, "1");
		app.unmount();
		mountTill();
		api.toggleBarcodeScanner();
		app.unmount();
		mountTill();
		expect(api.scannerEnabled.value).toBe(false);
	});

	it("starts off for a cashier who never used it", () => {
		expect(api.scannerEnabled.value).toBe(false);
	});
});

describe("scanner on by default (POS Profile setting)", () => {
	const isOn = () => [api.scannerEnabled.value, api.autoAddEnabled.value];
	function openTill() {
		app.unmount();
		mountTill();
	}

	it("starts on for a cashier who never used the button", () => {
		onByDefault.value = true;
		openTill();
		expect(isOn()).toEqual([true, true]);
	});

	it("turns on when the profile arrives after the till has opened", () => {
		openTill();
		expect(isOn()).toEqual([false, false]);
		onByDefault.value = true;
		expect(isOn()).toEqual([true, true]);
	});

	it("comes back on at the next start after a cashier switched it off", async () => {
		onByDefault.value = true;
		openTill();
		api.toggleBarcodeScanner();
		await nextTick();
		expect(isOn()).toEqual([false, false]);
		openTill();
		expect(isOn()).toEqual([true, true]);
	});

	it("changes nothing where the setting is off or missing", () => {
		for (const value of [false, undefined]) {
			onByDefault.value = value;
			openTill();
			expect(isOn()).toEqual([false, false]);
		}
		localStorage.setItem(KEY, "1");
		openTill();
		expect(isOn()).toEqual([true, true]);
	});
});
