# Copyright (c) 2026, BrainWise and contributors
# For license information, please see license.txt

"""Tests for the "Sell Below Minimum Price" action. The price rule itself belongs to the app
that registers ``pos_price_breaches``; here it is faked."""

from unittest.mock import patch

import frappe
from frappe.tests.utils import FrappeTestCase

from pos_next.authorization import gate, grants, registry
from pos_next.authorization.tests.helpers import make_unmigrated_rule

ACTION = "Sell Below Minimum Price"
PROFILE = "_PNXT_AUTH_TILL"
FAKE = "pos_next.authorization.tests.test_actions_price.fake_breaches"


def fake_breaches(doc):
	return [
		{"item_code": row["item_code"], "uom": row["uom"], "shortfall": row["shortfall"]}
		for row in doc.get("items") or []
		if row.get("shortfall")
	]


def _row(item="SOAP", uom="Nos", shortfall=1.0):
	return frappe._dict(item_code=item, uom=uom, shortfall=shortfall)


def _doc(*rows, **kwargs):
	values = {
		"doctype": "Sales Invoice",
		"name": "_PNXT_AUTH_SINV_1",
		"is_pos": 1,
		"pos_profile": PROFILE,
		"items": list(rows) or [_row()],
		"flags": frappe._dict(),
	}
	values.update(kwargs)
	return frappe._dict(values)


def _token(lines="SOAP|Nos", shortfall=1.0):
	# as request_grant builds it: amount is always set there, and is not the shortfall
	context = {"pos_profile": PROFILE, "lines": lines, "shortfall": shortfall, "amount": 0.0}
	return grants.issue(ACTION, "Administrator", registry.get(ACTION).binding(context))


class TestSellBelowMinimumPrice(FrappeTestCase):
	def setUp(self):
		frappe.db.delete("POS Authorization Rule", {"action": ACTION})
		real = frappe.get_hooks
		self.hooks = [FAKE]
		patcher = patch.object(
			frappe,
			"get_hooks",
			side_effect=lambda hook=None, *a, **kw: (
				self.hooks if hook == "pos_price_breaches" else real(hook, *a, **kw)
			),
		)
		patcher.start()
		self.addCleanup(patcher.stop)

	def tearDown(self):
		frappe.db.delete("POS Authorization Rule", {"action": ACTION})

	def submit(self, doc, token=None):
		if token:
			doc.flags[gate.TOKEN_FLAG] = token
		doc.set = doc.__setitem__
		gate.enforce_document(doc)

	def fires(self, doc) -> bool:
		return registry.get(ACTION).applies(doc)

	def test_price_applies_only_to_breaching_non_return_invoice(self):
		self.assertTrue(self.fires(_doc()))
		self.assertFalse(self.fires(_doc(_row(shortfall=0))))
		self.assertFalse(self.fires(_doc(is_return=1)))
		self.assertFalse(self.fires(_doc(is_pos=0)))  # back office goes by role, not by PIN

	def test_price_not_applied_on_offline_sync(self):
		make_unmigrated_rule(ACTION)
		doc = _doc(flags=frappe._dict(pos_offline_sync=True))
		self.assertFalse(self.fires(doc))
		gate.enforce_document(doc)

	def test_no_hook_never_applies(self):
		self.hooks = []
		make_unmigrated_rule(ACTION)
		self.assertFalse(self.fires(_doc()))
		gate.enforce_document(_doc())

	def test_without_rule_the_gate_lets_it_through(self):
		gate.enforce_document(_doc())

	def test_without_token_refused_with_rule(self):
		make_unmigrated_rule(ACTION)
		with self.assertRaises(frappe.ValidationError):
			self.submit(_doc())

	def test_lower_shortfall_accepted_higher_refused(self):
		make_unmigrated_rule(ACTION)
		doc = _doc(_row(shortfall=0.5))
		self.submit(doc, _token(shortfall=1.0))
		self.assertEqual(doc.custom_authorized_by, "Administrator")
		with self.assertRaises(frappe.ValidationError):
			self.submit(_doc(_row(shortfall=2.0)), _token(shortfall=1.0))

	def test_largest_shortfall_and_sorted_lines_match_the_preview(self):
		make_unmigrated_rule(ACTION)
		doc = _doc(_row("SOAP", "Nos", 3.0), _row("PEN", "Box", 1.0), _row("SOAP", "Nos", 2.0))
		self.submit(doc, _token("PEN|Box,SOAP|Nos", 3.0))

	def test_other_lines_refused(self):
		make_unmigrated_rule(ACTION)
		with self.assertRaises(frappe.ValidationError):
			self.submit(_doc(_row("PEN")), _token())

	def test_token_replayed_on_another_invoice_refused(self):
		make_unmigrated_rule(ACTION)
		token = _token()
		self.submit(_doc(), token)
		self.submit(_doc(), token)  # retry of the same invoice
		with self.assertRaises(frappe.ValidationError):
			self.submit(_doc(name="_PNXT_AUTH_SINV_2"), token)
