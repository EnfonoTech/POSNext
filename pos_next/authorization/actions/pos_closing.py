# Copyright (c) 2026, BrainWise and contributors
# For license information, please see license.txt

"""POS Closing Shift authorization: a supervisor approves the close.

The grant is pinned to the till and its opening shift, so it cannot close another one. An
approver needs none to close someone else's shift (their own only when the rule allows
self-approval): Desk, ``frappe.client.submit`` and amend carry no token.
"""

import frappe


from pos_next.authorization.registry import Action, register

ACTION_CLOSE_POS_SHIFT = "Close POS Shift"


def _binding(ctx: dict) -> dict:
	"""The POS sends ``pos_opening_shift``; at submit it is read from the document."""
	doc = ctx.get("doc") or {}
	return {
		"pos_profile": ctx.get("pos_profile"),
		"opening_shift": ctx.get("pos_opening_shift") or doc.get("pos_opening_shift"),
	}


def shift_user(opening_shift):
	return opening_shift and frappe.db.get_value("POS Opening Shift", opening_shift, "user")


def _is_own(ctx: dict) -> bool:
	"""The cashier of a shift is the opening shift's user, not what the closing says."""
	user = shift_user(_binding(ctx)["opening_shift"])
	return not user or user == frappe.session.user


register(
	Action(
		name=ACTION_CLOSE_POS_SHIFT,
		doctype="POS Closing Shift",
		binding=_binding,
		approver_may_act=True,
		is_own=_is_own,
	)
)
