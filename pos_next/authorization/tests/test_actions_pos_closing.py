# Copyright (c) 2026, BrainWise and contributors
# For license information, please see license.txt

"""Tests for the "Close POS Shift" action and the closing endpoint that spends its grant."""

import json
from unittest.mock import patch

import frappe
from frappe.tests.utils import FrappeTestCase

from pos_next import hooks
from pos_next.authorization import gate, grants, registry
from pos_next.authorization.tests.helpers import make_unmigrated_rule
from pos_next.pos_next.doctype.pos_closing_shift import pos_closing_shift as closing

ACTION = "Close POS Shift"
PROFILE = "_PNXT_AUTH_TILL"
SHIFT = "_PNXT_AUTH_SHIFT"


class _ClosingDoc(frappe._dict):
	"""A closing shift that runs the real gate on submit and writes nothing."""

	def save(self):
		pass

	def submit(self):
		gate.enforce_document(self)
		if self.fail:
			raise frappe.ValidationError("submit failed")

	def set(self, key, value):
		self[key] = value


def _doc(**kwargs):
	values = {
		"doctype": "POS Closing Shift",
		"name": "_PNXT_AUTH_CLOSE_1",
		"pos_profile": PROFILE,
		"pos_opening_shift": SHIFT,
		"flags": frappe._dict(),
	}
	values.update(kwargs)
	return _ClosingDoc(values)


def _token(shift=SHIFT):
	binding = registry.get(ACTION).binding({"pos_profile": PROFILE, "pos_opening_shift": shift})
	return grants.issue(ACTION, "Administrator", binding)


class TestClosePOSShift(FrappeTestCase):
	def setUp(self):
		frappe.db.delete("POS Authorization Rule", {"action": ACTION})

	def tearDown(self):
		frappe.db.delete("POS Authorization Rule", {"action": ACTION})

	def submit(self, doc, token=None):
		payload = {"doctype": "POS Closing Shift", "custom_authorized_by": "Guest"}
		if token:
			payload["authorization_token"] = token
		real_get_doc = frappe.get_doc

		def fake(*args, **kwargs):
			# only the closing payload is faked; rules and logs are still read and written
			if args and isinstance(args[0], dict) and args[0].get("doctype") == "POS Closing Shift":
				return doc
			return real_get_doc(*args, **kwargs)

		with patch.object(closing.frappe, "get_doc", side_effect=fake) as get_doc:
			result = closing.submit_closing_shift(json.dumps(payload))
		self.assertNotIn("authorization_token", get_doc.call_args_list[0].args[0])
		return result

	def test_wired_to_the_gate(self):
		self.assertEqual(
			hooks.doc_events["POS Closing Shift"]["before_submit"],
			"pos_next.authorization.gate.enforce_document",
		)
		self.assertIn(ACTION, [a.name for a in registry.for_doctype("POS Closing Shift")])

	def test_closing_without_rule_unchanged(self):
		doc = _doc()
		self.assertEqual(self.submit(doc), doc.name)
		self.assertIsNone(doc.get("custom_authorized_by"))  # a client cannot name its own approver

	def test_closing_without_token_refused_with_rule(self):
		make_unmigrated_rule(ACTION)
		with self.assertRaises(frappe.ValidationError):
			self.submit(_doc())

	def test_closing_with_token_passes(self):
		make_unmigrated_rule(ACTION)
		doc = _doc()
		self.submit(doc, _token())
		self.assertEqual(doc.custom_authorized_by, "Administrator")

	def test_token_of_other_shift_refused(self):
		make_unmigrated_rule(ACTION)
		with self.assertRaises(frappe.ValidationError):
			self.submit(_doc(), _token("_PNXT_AUTH_OTHER_SHIFT"))

	def test_failed_submit_releases_token(self):
		make_unmigrated_rule(ACTION)
		token = _token()
		with self.assertRaisesRegex(frappe.ValidationError, "submit failed"):
			self.submit(_doc(fail=True), token)
		# the retry is a new document: naming may have moved on
		self.submit(_doc(name="_PNXT_AUTH_CLOSE_2"), token)

	def test_spent_token_stays_spent(self):
		make_unmigrated_rule(ACTION)
		token = _token()
		self.submit(_doc(), token)
		with self.assertRaises(frappe.ValidationError):
			self.submit(_doc(name="_PNXT_AUTH_CLOSE_2"), token)

	def test_failure_on_an_already_closed_document_keeps_the_token_spent(self):
		make_unmigrated_rule(ACTION)
		token = _token()
		self.submit(_doc(), token)
		with patch.object(closing.frappe.db, "exists", return_value=True):
			with self.assertRaises(frappe.ValidationError):
				self.submit(_doc(fail=True), token)
		with self.assertRaises(frappe.ValidationError):
			self.submit(_doc(name="_PNXT_AUTH_CLOSE_2"), token)

	def test_validate_takes_the_profile_from_the_opening_shift(self):
		"""The rule is chosen by pos_profile, so the request's own value is not believed."""
		doc = frappe.new_doc("POS Closing Shift")
		doc.update({"user": "Administrator", "pos_opening_shift": SHIFT, "pos_profile": "_PNXT_AUTH_OTHER"})
		shift = frappe._dict(status="Open", pos_profile=PROFILE)
		with patch.object(closing.frappe.db, "get_value", return_value=shift):
			with patch.object(closing.frappe, "get_all", return_value=[]):
				doc.validate()
		self.assertEqual(doc.pos_profile, PROFILE)
