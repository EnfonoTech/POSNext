import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const submit = vi.fn();
vi.mock("frappe-ui", async () => {
	const { reactive } = await import("vue");
	return { createResource: () => reactive({ submit, fetch: submit, reload: submit }), call: vi.fn() };
});
globalThis.__ = (s) => s;

import { recallForProfile, rememberForProfile } from "./profileCache";

beforeEach(() => {
	localStorage.clear();
	setActivePinia(createPinia());
});
afterEach(() => vi.restoreAllMocks());

describe("profile cache", () => {
	it("keeps a value per profile", () => {
		rememberForProfile("tax_rules", "Counter 1", [{ rate: 15 }]);
		expect(recallForProfile("tax_rules", "Counter 1")).toEqual([{ rate: 15 }]);
		expect(recallForProfile("tax_rules", "Counter 2")).toBeNull();
	});
	it("does not break when nothing usable is stored", () => {
		localStorage.setItem("pos_next_tax_rules::Counter 1", "{broken");
		expect(recallForProfile("tax_rules", "Counter 1")).toBeNull();
	});
});

describe("tax rules after an offline start", () => {
	it("keeps charging VAT with the rules of the last online start", async () => {
		const { useInvoice } = await import("@/composables/useInvoice");
		const rules = [{ charge_type: "On Net Total", rate: 15 }];
		submit.mockResolvedValueOnce(rules);
		await useInvoice().loadTaxRules("Counter 1");

		vi.spyOn(console, "error").mockImplementation(() => {});
		submit.mockRejectedValueOnce(new TypeError("Failed to fetch"));
		const offline = useInvoice();
		expect(await offline.loadTaxRules("Counter 1")).toEqual(rules);
		expect(offline.taxRules.value).toEqual(rules);
	});
});
