# Copyright (c) 2026, BrainWise and contributors
# For license information, please see license.txt

"""Selling below the minimum price: a supervisor approves the sale.

POS Next has no minimum price of its own. An app that has one registers the hook
``pos_price_breaches``: ``(doc) -> [{"item_code", "uom", "shortfall"}]``. Without it this
action never applies.

The grant is pinned to the till, the lines below minimum and the largest shortfall.
"""

import frappe
from frappe.utils import cint, flt

from pos_next.authorization.registry import Action, register

ACTION_SELL_BELOW_MINIMUM_PRICE = "Sell Below Minimum Price"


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


def _binding(ctx: dict) -> dict:
	"""The POS sends ``lines`` and ``shortfall``; at submit both come from the document.

	``amount`` is the shortfall, so a price nearer the minimum passes and a lower one does not.
	The context's own ``amount`` (the invoice total) is deliberately not used.
	"""
	lines, shortfall = ctx.get("lines"), ctx.get("shortfall")
	if lines is None:
		found = _breaches(ctx.get("doc") or {})
		lines = ",".join(sorted({f"{line['item_code']}|{line['uom']}" for line in found}))
		shortfall = max((flt(line["shortfall"]) for line in found), default=0)

	return {"pos_profile": ctx.get("pos_profile"), "lines": lines, "amount": flt(shortfall)}


register(
	Action(
		name=ACTION_SELL_BELOW_MINIMUM_PRICE,
		doctype="Sales Invoice",
		applies=_applies,
		binding=_binding,
	)
)
