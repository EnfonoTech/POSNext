/**
 * Item lookup on the data stored on the device. Pure functions, used by the
 * offline worker and by the scan path when the server cannot be reached.
 */

const lower = (value) => String(value ?? "").trim().toLowerCase();

/** All barcodes of an item as a list. The server sends several as "111,222". */
export function extractBarcodes(item) {
	if (Array.isArray(item.barcodes)) return item.barcodes;
	const raw = item.barcode || item.item_barcode;
	if (!raw) return [];
	const list = Array.isArray(raw)
		? raw.map((b) => (b && typeof b === "object" ? b.barcode : b))
		: String(raw).split(",");
	return list.map((b) => String(b ?? "").trim()).filter(Boolean);
}

/**
 * The item in the unit its barcode was made for, or null when the device does
 * not know enough to be sure. A wrong unit would mean a wrong price.
 */
function withBarcodeUom(item) {
	const uoms = String(item.barcode_uoms || "")
		.split(",")
		.filter(Boolean);
	const currentUom = item.uom || item.stock_uom;
	if (uoms.every((uom) => uom === currentUom)) return item;
	// The device knows the units and the barcodes, but not which belongs to which
	if (uoms.length > 1 || extractBarcodes(item).length > 1) return null;

	const uom = uoms[0];
	const rate = item.uom_prices?.[uom];
	const factor =
		uom === item.stock_uom
			? 1
			: item.item_uoms?.find((row) => row.uom === uom)?.conversion_factor;
	if (!rate || !factor) return null;
	return { ...item, uom, rate, price_list_rate: rate, conversion_factor: factor };
}

/** Exact match only: first by barcode, then by item code, like the server. */
export function findItemForBarcode(barcode, items) {
	const wanted = lower(barcode);
	if (!wanted) return null;
	const usable = (items || []).filter((item) => !item.disabled);
	const byBarcode = usable.find((item) =>
		extractBarcodes(item).some((code) => lower(code) === wanted)
	);
	if (byBarcode) return withBarcodeUom(byBarcode);
	return usable.find((item) => lower(item.item_code) === wanted) || null;
}

/** Items that contain every word of the search text, best match first. */
export function rankItemsByWords(items, searchTerm, limit) {
	const term = lower(searchTerm);
	const words = term.split(/\s+/).filter(Boolean);
	const score = (name, code) => {
		if (name === term) return 1000;
		if (code === term) return 900;
		if (name.startsWith(term)) return 500;
		if (code.startsWith(term)) return 400;
		return 100;
	};
	const found = [];
	for (const item of items) {
		if (item.disabled) continue;
		const name = lower(item.item_name);
		const code = lower(item.item_code);
		const text = `${code} ${name} ${lower(item.description)}`;
		if (words.every((word) => text.includes(word))) {
			found.push({ item, score: score(name, code) });
		}
	}
	return found
		.sort((a, b) => b.score - a.score)
		.slice(0, limit)
		.map(({ item }) => item);
}

/** True when the server never answered; false when it answered with an error. */
export function isNetworkError(error) {
	return error instanceof TypeError && !error.exc_type;
}
