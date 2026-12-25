import { describe, expect, it } from "vitest";
import {
	extractBarcodes,
	findItemForBarcode,
	isNetworkError,
	rankItemsByWords,
} from "./itemLookup";

const item = (over) => ({
	item_code: "000015",
	item_name: "QISTA TAJ 95GM",
	stock_uom: "Carton",
	uom: "Carton",
	rate: 232,
	price_list_rate: 232,
	conversion_factor: 1,
	item_uoms: [],
	uom_prices: { Carton: 232 },
	barcodes: ["6281009001111"],
	barcode_uoms: null,
	...over,
});

describe("extractBarcodes", () => {
	it("splits the joined list the server sends for an item with several barcodes", () => {
		expect(extractBarcodes({ barcode: "111,222" })).toEqual(["111", "222"]);
	});
	it("keeps one barcode, a ready list, and an empty item", () => {
		expect(extractBarcodes({ barcode: "111" })).toEqual(["111"]);
		expect(extractBarcodes({ barcodes: ["1", "2"] })).toEqual(["1", "2"]);
		expect(extractBarcodes({ item_barcode: [{ barcode: "9" }] })).toEqual(["9"]);
		expect(extractBarcodes({ barcode: null })).toEqual([]);
	});
});

describe("findItemForBarcode", () => {
	it("finds the item by its exact barcode", () => {
		expect(findItemForBarcode("6281009001111", [item()]).item_code).toBe("000015");
	});
	it("finds the item by its exact code, as the server does", () => {
		expect(findItemForBarcode("000015", [item()]).item_code).toBe("000015");
	});
	it("ignores upper and lower case, as the server does", () => {
		expect(findItemForBarcode("ab-9", [item({ barcodes: ["AB-9"] })])).not.toBeNull();
	});
	it("prefers a barcode over another item's code", () => {
		const byCode = item({ item_code: "777", barcodes: [] });
		const byBarcode = item({ item_code: "888", barcodes: ["777"] });
		expect(findItemForBarcode("777", [byCode, byBarcode]).item_code).toBe("888");
	});
	it("never takes a partial match", () => {
		expect(findItemForBarcode("00001", [item()])).toBeNull();
		expect(findItemForBarcode("628100900", [item()])).toBeNull();
	});
	it("skips disabled items", () => {
		expect(findItemForBarcode("000015", [item({ disabled: 1 })])).toBeNull();
	});
	it("uses the unit and price of a barcode made for another unit", () => {
		const found = findItemForBarcode("P1", [
			item({
				barcodes: ["P1"],
				barcode_uoms: "Piece",
				item_uoms: [{ uom: "Piece", conversion_factor: 0.041667 }],
				uom_prices: { Carton: 232, Piece: 10 },
			}),
		]);
		expect(found).toMatchObject({
			uom: "Piece",
			rate: 10,
			price_list_rate: 10,
			conversion_factor: 0.041667,
		});
	});
	it("refuses to guess when the unit or its price is not known offline", () => {
		const twoBarcodes = item({ barcodes: ["P1", "C1"], barcode_uoms: "Piece" });
		const noPrice = item({ barcodes: ["P1"], barcode_uoms: "Piece" });
		expect(findItemForBarcode("P1", [twoBarcodes])).toBeNull();
		expect(findItemForBarcode("P1", [noPrice])).toBeNull();
	});
	it("does not guess the unit for an item found by its code", () => {
		const found = findItemForBarcode("000015", [
			item({ barcodes: ["P1", "C1"], barcode_uoms: "Piece" }),
		]);
		expect(found.uom).toBe("Carton");
	});
});

describe("rankItemsByWords", () => {
	it("finds an item far down a long list", () => {
		const many = Array.from({ length: 16000 }, (_, i) => ({
			item_code: `A${i}`,
			item_name: `FILLER ${i}`,
		}));
		many.push({ item_code: "926561", item_name: "JUICE DRINK LOLO 18*125ml" });
		expect(rankItemsByWords(many, "juice lolo", 50).map((i) => i.item_code)).toEqual(["926561"]);
	});
	it("puts names that start with the text first and keeps the limit", () => {
		const list = [
			{ item_code: "1", item_name: "BIG WATER 200ml" },
			{ item_code: "2", item_name: "WATER 200ml NOVA" },
			{ item_code: "3", item_name: "WATER 200ml OLD", disabled: 1 },
		];
		expect(rankItemsByWords(list, "WATER 200ml", 50).map((i) => i.item_code)).toEqual(["2", "1"]);
		expect(rankItemsByWords(list, "WATER 200ml", 1)).toHaveLength(1);
	});
});

describe("isNetworkError", () => {
	it("tells a lost connection from an answer of the server", () => {
		expect(isNetworkError(new TypeError("Failed to fetch"))).toBe(true);
		const answer = Object.assign(new Error("not found"), { exc_type: "ValidationError" });
		expect(isNetworkError(answer)).toBe(false);
	});
});
