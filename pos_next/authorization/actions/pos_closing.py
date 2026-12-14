# Copyright (c) 2026, BrainWise and contributors
# For license information, please see license.txt

"""POS Closing Shift authorization: a supervisor approves the close.

The grant is pinned to the till and its opening shift, so it cannot close another one. An
approver closing as themselves needs none: Desk, ``frappe.client.submit`` and amend carry no
token.
"""

from pos_next.authorization.registry import Action, register

ACTION_CLOSE_POS_SHIFT = "Close POS Shift"


def _binding(ctx: dict) -> dict:
	"""The POS sends ``pos_opening_shift``; at submit it is read from the document."""
	doc = ctx.get("doc") or {}
	return {
		"pos_profile": ctx.get("pos_profile"),
		"opening_shift": ctx.get("pos_opening_shift") or doc.get("pos_opening_shift"),
	}


register(
	Action(
		name=ACTION_CLOSE_POS_SHIFT,
		doctype="POS Closing Shift",
		binding=_binding,
		approver_may_act=True,
	)
)
