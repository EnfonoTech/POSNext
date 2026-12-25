/**
 * Regression guard: part quantities typed in the cart (ENFA-2231).
 *
 * The quantity box handles every key press. Typing 0.5 starts with "0", which
 * used to remove the item before the rest was typed. These tests type key by
 * key into the real component, wired to the real invoice maths.
 */

import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, nextTick } from "vue";

vi.mock("frappe-ui", () => ({
	createResource: () => ({ data: null, loading: false, fetch: vi.fn(), reload: vi.fn(), submit: vi.fn() }),
	call: vi.fn(),
	toast: vi.fn(),
	FeatherIcon: { template: "<i />" },
}));
vi.mock("@/utils/logger", () => {
	const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), success: vi.fn() };
	return { logger: { ...log, create: () => log } };
});
vi.mock("@/utils/offline/workerClient", () => ({ offlineWorker: {} }));
vi.mock("@/utils/offline", () => ({ isOffline: () => false }));
vi.mock("@/stores/posCart", () => ({ usePOSCartStore: () => ({ pendingItemsQueue: [] }) }));
vi.mock("@/stores/posOffers", () => ({
	usePOSOffersStore: () => ({ setOffers: vi.fn(), allEligibleOffers: [], availableOffers: [] }),
}));
vi.mock("@/stores/posSettings", () => ({ usePOSSettingsStore: () => ({}) }));
vi.mock("@/stores/customerSearch", () => ({
	useCustomerSearchStore: () => ({ allCustomers: [], filteredCustomers: [], loadAllCustomers: vi.fn() }),
}));
vi.mock("./EditItemDialog.vue", () => ({ default: { template: "<div />" } }));

globalThis.__ = (s) => s;

const { useInvoice } = await import("@/composables/useInvoice");
const { default: InvoiceCart } = await import("./InvoiceCart.vue");

let invoice;
let wrapper;

const cartItem = () => invoice.invoiceItems.value[0];
const box = () => wrapper.find('input[aria-label="Quantity"]');

/** Type like a person: replace the text, one key at a time. */
async function type(text) {
	const el = box().element;
	el.focus();
	el.value = "";
	for (const key of text) {
		el.value += key;
		el.dispatchEvent(new Event("input"));
		await nextTick();
		expect(box().exists(), `item gone after typing "${el.value}"`).toBe(true);
	}
}

async function leave() {
	box().element.blur();
	await nextTick();
}

async function clear() {
	await box().setValue("");
}

beforeEach(async () => {
	document.body.innerHTML = "";
	setActivePinia(createPinia());
	invoice = useInvoice();
	invoice.addItem({ item_code: "TUNA", item_name: "Tuna", rate: 100, price_list_rate: 100, uom: "Carton", stock_uom: "Carton" });
	const Host = defineComponent({
		setup: () => () =>
			h(InvoiceCart, {
				items: [...invoice.invoiceItems.value],
				onUpdateQuantity: invoice.updateItemQuantity,
				onRemoveItem: invoice.removeItem,
			}),
	});
	wrapper = mount(Host, { attachTo: document.body, global: { mocks: { __: globalThis.__ } } });
	await nextTick();
});

describe("typing a quantity in the cart", () => {
	it.each([
		["0.5", 0.5, 50],
		[".5", 0.5, 50],
		["1.5", 1.5, 150],
		["10", 10, 1000],
		["0.25", 0.25, 25],
		["0.05", 0.05, 5],
		["1.05", 1.05, 105],
	])("%s keeps the item with the right amount", async (text, qty, amount) => {
		await type(text);
		expect(box().element.value).toBe(text);
		await leave();
		expect(cartItem().quantity).toBe(qty);
		expect(cartItem().amount).toBeCloseTo(amount, 2);
		expect(invoice.subtotal.value).toBeCloseTo(amount, 2);
		expect(box().element.value).toBe(String(qty));
	});

	it.each(["0.5", "1.05"])("a refresh of the cart in the middle of %s keeps the typed text", async (text) => {
		const el = box().element;
		el.focus();
		el.value = "";
		for (const key of text) {
			el.value += key;
			el.dispatchEvent(new Event("input"));
			cartItem().refreshed = (cartItem().refreshed || 0) + 1;
			invoice.invoiceItems.value = [...invoice.invoiceItems.value];
			await nextTick();
		}
		await leave();
		expect(cartItem().quantity).toBe(Number(text));
	});

	it.each(["0", "0.", "0.0", "-1"])("%s removes the item on leaving the box", async (text) => {
		await type(text);
		await leave();
		expect(invoice.invoiceItems.value).toHaveLength(0);
	});

	it("deleting 0.5 back to 0 removes the item on leaving the box", async () => {
		await type("0.5");
		await box().setValue("0.");
		await box().setValue("0");
		await leave();
		expect(invoice.invoiceItems.value).toHaveLength(0);
	});

	it("an emptied box keeps the last quantity and shows it again", async () => {
		await type("3");
		await clear();
		await leave();
		expect(cartItem().quantity).toBe(3);
		expect(box().element.value).toBe("3");
	});
});

describe("buttons", () => {
	const click = (label) => wrapper.find(`button[aria-label="${label}"]`).trigger("click");

	it("+ and - step by 1, and - at 1 removes the item", async () => {
		await click("Increase quantity");
		expect(cartItem().quantity).toBe(2);
		expect(box().element.value).toBe("2");
		await click("Decrease quantity");
		expect(cartItem().quantity).toBe(1);
		await click("Decrease quantity");
		expect(invoice.invoiceItems.value).toHaveLength(0);
	});

	it("+ after typing 0.5 steps by 0.5", async () => {
		await type("0.5");
		await leave();
		await click("Increase quantity");
		expect(cartItem().quantity).toBe(1);
	});

	it("the remove button removes the item", async () => {
		const remove = wrapper.findAll("button").find((b) => (b.attributes("aria-label") || "").startsWith("Remove"));
		await remove.trigger("click");
		expect(invoice.invoiceItems.value).toHaveLength(0);
	});
});
