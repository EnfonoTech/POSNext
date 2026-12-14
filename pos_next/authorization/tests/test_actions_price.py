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
	"""As the real hook: one entry per row below minimum, with no quantity and no row number."""
	return [
		{"item_code": row["item_code"], "uom": row["uom"], "shortfall": row["shortfall"]}
		for row in doc.get("items") or []
		if row.get("shortfall")
	]


def _row(item="SOAP", uom="Nos", shortfall=1.0, qty=1, factor=1):
	return frappe._dict(
		item_code=item, uom=uom, shortfall=shortfall, qty=qty, conversion_factor=factor
	)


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


def _line(item="SOAP", stock_qty=1, shortfall=1.0):
	return {"item_code": item, "stock_qty": stock_qty, "shortfall": shortfall}


def _token(*lines, **context):
	# as request_grant builds it: amount is always set there, and means nothing here
	context = {"pos_profile": PROFILE, "amount": 0.0, **context}
	if "doc" not in context:
		context.setdefault("lines", list(lines) or [_line()])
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

	def assertAllowed(self, approved, *rows):
		self.submit(_doc(*rows), _token(*approved))

	def assertRefused(self, approved, *rows):
		with self.assertRaises(frappe.ValidationError):
			self.submit(_doc(*rows), _token(*approved))

	def test_lower_shortfall_accepted_higher_refused(self):
		make_unmigrated_rule(ACTION)
		doc = _doc(_row(shortfall=0.5))
		self.submit(doc, _token(_line(shortfall=1.0)))
		self.assertEqual(doc.custom_authorized_by, "Administrator")
		self.assertRefused([_line(shortfall=1.0)], _row(shortfall=1.01))

	def test_quantity_is_bound(self):
		make_unmigrated_rule(ACTION)
		self.assertAllowed([_line(stock_qty=5)], _row(qty=3))
		self.assertRefused([_line(stock_qty=1)], _row(qty=1000))

	def test_quantity_is_counted_in_stock_units(self):
		make_unmigrated_rule(ACTION)
		self.assertAllowed([_line(stock_qty=40)], _row(uom="Carton", factor=40))
		self.assertRefused([_line(stock_qty=1)], _row(uom="Carton", factor=40))

	def test_every_line_is_bound_not_only_the_worst(self):
		make_unmigrated_rule(ACTION)
		approved = [_line("SOAP", 1, 10), _line("PEN", 1, 1)]
		self.assertAllowed(approved, _row("PEN"), _row(shortfall=10))
		self.assertAllowed(approved, _row(shortfall=10))  # a line dropped
		self.assertRefused(approved, _row(shortfall=10), _row("PEN", shortfall=10))

	def test_new_breaching_item_refused(self):
		make_unmigrated_rule(ACTION)
		self.assertRefused([_line()], _row("PEN"))
		self.assertRefused([_line()], _row(), _row("PEN"))

	def test_repeated_rows_do_not_multiply_the_quantity(self):
		make_unmigrated_rule(ACTION)
		self.assertRefused([_line(stock_qty=2)], _row(qty=2), _row(qty=2))
		self.assertAllowed([_line(stock_qty=4)], _row(qty=2), _row(qty=2))  # one line split
		self.assertAllowed([_line(stock_qty=2), _line(stock_qty=2)], _row(qty=4))  # two merged

	def test_quantity_approved_cheaply_does_not_cover_a_deeper_price(self):
		make_unmigrated_rule(ACTION)
		approved = [_line(stock_qty=1, shortfall=10), _line(stock_qty=100, shortfall=1)]
		self.assertAllowed(approved, _row(shortfall=10), _row(qty=100))
		self.assertAllowed(approved, _row(shortfall=1, qty=101))
		self.assertRefused(approved, _row(shortfall=10, qty=2))

	def test_rows_above_minimum_add_nothing_to_the_approval(self):
		"""Same item and unit, one row below minimum and one not: only the first is approved."""
		make_unmigrated_rule(ACTION)
		token = _token(doc=_doc(_row(qty=1), _row(shortfall=0, qty=100)))
		with self.assertRaises(frappe.ValidationError):
			self.submit(_doc(_row(qty=101)), token)

	def test_approval_taken_from_a_document(self):
		make_unmigrated_rule(ACTION)
		rows = [_row(shortfall=3, qty=2), _row("PEN", "Box", factor=12)]
		self.submit(_doc(*rows), _token(doc=_doc(*rows)))

	def test_approval_without_quantities_covers_nothing(self):
		make_unmigrated_rule(ACTION)
		with self.assertRaises(frappe.ValidationError):
			self.submit(_doc(), _token(lines="SOAP|Nos", shortfall=1.0))

	def test_approval_of_another_till_refused(self):
		make_unmigrated_rule(ACTION)
		with self.assertRaises(frappe.ValidationError):
			self.submit(_doc(pos_profile="_PNXT_AUTH_OTHER"), _token())

	def test_token_replayed_on_another_invoice_refused(self):
		make_unmigrated_rule(ACTION)
		token = _token()
		self.submit(_doc(), token)
		self.submit(_doc(), token)  # retry of the same invoice
		with self.assertRaises(frappe.ValidationError):
			self.submit(_doc(name="_PNXT_AUTH_SINV_2"), token)
