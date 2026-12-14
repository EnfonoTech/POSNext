# Copyright (c) 2026, BrainWise and contributors
# For license information, please see license.txt

"""Selling below the minimum price: a supervisor approves the sale.

POS Next has no minimum price of its own. An app that has one registers the hook
``pos_price_breaches``: ``(doc) -> [{"item_code", "uom", "shortfall"}]``. Without it this
action never applies.

The grant is pinned to the till and to each line below minimum: its item, its quantity in
stock units and its shortfall per stock unit. Selling less, or nearer the minimum, is covered.
"""

import frappe
from frappe.utils import cint, flt

from pos_next.authorization.registry import Action, register

ACTION_SELL_BELOW_MINIMUM_PRICE = "Sell Below Minimum Price"

# float noise only: a price 0.01 lower is a lower price
_EPSILON = 0.001


def _breaches(doc) -> list:
	hooks = frappe.get_hooks("pos_price_breaches")
	return (frappe.get_attr(hooks[-1])(doc) or []) if hooks else []


def _applies(doc) -> bool:
	# A back office invoice is judged by role, not by PIN. An offline sale is already made:
	# the goods have left the shop, so it syncs and the hook's app records the breach.
	if not cint(doc.get("is_pos")) or cint(doc.get("is_return")):
		return False
	if (doc.get("flags") or {}).get("pos_offline_sync"):
		return False
	return bool(_breaches(doc))


def _lines_from_doc(doc) -> list:
	"""The rows below minimum, as ``{item_code, stock_qty, shortfall}``.

	The hook names no row and no quantity, and an item can be on several rows at different
	prices, so each row of a breaching item is judged on its own, against the whole
	document's discount and totals.
	"""
	items = {line["item_code"] for line in _breaches(doc)}
	lines = []
	for row in doc.get("items") or []:
		if row.get("item_code") not in items:
			continue
		for found in _breaches(frappe._dict(doc, items=[row])):
			lines.append(
				{
					"item_code": row.get("item_code"),
					"stock_qty": flt(row.get("qty")) * (flt(row.get("conversion_factor")) or 1),
					"shortfall": found["shortfall"],
				}
			)
	return lines


def _binding(ctx: dict) -> dict:
	"""The POS sends ``lines`` (as :func:`_lines_from_doc` returns them) or the priced
	invoice as ``doc``; at submit they come from the document. Anything else approves nothing.
	"""
	lines = ctx.get("lines")
	if not isinstance(lines, list):
		lines = _lines_from_doc(ctx.get("doc") or {})

	return {
		"pos_profile": ctx.get("pos_profile"),
		"lines": [
			{
				"item_code": line.get("item_code"),
				"stock_qty": flt(line.get("stock_qty")),
				"shortfall": flt(line.get("shortfall")),
			}
			for line in lines
		],
	}


def _quantity(lines: list, item_code: str, shortfall: float) -> float:
	"""Stock units of ``item_code`` sold at least ``shortfall`` below minimum."""
	return sum(
		max(line["stock_qty"], 0)
		for line in lines
		if line["item_code"] == item_code and line["shortfall"] >= shortfall
	)


def _covers(approved: dict, actual: dict) -> bool:
	"""Every unit below minimum needs its own approved unit, of the same item, at least as
	far below. Counting per depth rather than per row lets rows be split or merged, and stops
	a small deep approval and a large shallow one from being mixed.
	"""
	if (approved.get("pos_profile") or None) != (actual.get("pos_profile") or None):
		return False

	return all(
		_quantity(actual["lines"], line["item_code"], line["shortfall"])
		<= _quantity(approved["lines"], line["item_code"], line["shortfall"] - _EPSILON) + _EPSILON
		for line in actual["lines"]
	)


register(
	Action(
		name=ACTION_SELL_BELOW_MINIMUM_PRICE,
		doctype="Sales Invoice",
		applies=_applies,
		binding=_binding,
		covers=_covers,
	)
)
