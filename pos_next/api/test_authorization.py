# Copyright (c) 2026, BrainWise and contributors
# For license information, please see license.txt

"""Tests for pos_next.api.authorization — the endpoints themselves, not just the domain
functions underneath them.

request_grant() in particular is worth exercising end-to-end: it's the one place a
stale reference to a since-renamed pin.py constant (LOCKOUT_SECONDS -> lockout_seconds())
slipped through undetected, because every other authorization test calls pin_store /
policy / grants directly rather than through this API layer.
"""

import json
from unittest.mock import MagicMock, patch

import frappe
from frappe.tests.utils import FrappeTestCase

from pos_next.api import bootstrap, invoices
from pos_next.api.authorization import request_grant, set_authorization_pin
from pos_next.authorization import pin as pin_store
from pos_next.authorization.tests.helpers import (
	DUMMY_ACTION,
	GOOD_PIN,
	MANAGER,
	OTHER_PIN,
	OUTSIDER,
	ROLE,
	make_role,
	make_rule,
	make_user,
)


class TestRequestGrant(FrappeTestCase):
	@classmethod
	def setUpClass(cls):
		super().setUpClass()
		make_role(ROLE)
		make_user(MANAGER, [ROLE])
		pin_store.set_pin(MANAGER, GOOD_PIN)

	def setUp(self):
		frappe.set_user("Administrator")
		pin_store.clear_failures(MANAGER)
		make_rule(DUMMY_ACTION, [{"approver_type": "Role", "role": ROLE}])

	def test_wrong_pin_that_triggers_lockout_on_this_attempt_does_not_crash(self):
		"""The exact path the stale LOCKOUT_SECONDS reference broke: a wrong PIN whose
		failure count also crosses max_failures() on this very call.
		"""
		for _ in range(pin_store.max_failures() - 1):
			pin_store.register_failure(MANAGER)

		result = request_grant(DUMMY_ACTION, MANAGER, OTHER_PIN, context={})

		self.assertFalse(result["authorized"])
		self.assertIn("locked", result["message"].lower())

	def test_correct_pin_grants_a_token(self):
		result = request_grant(DUMMY_ACTION, MANAGER, GOOD_PIN, context={})
		self.assertTrue(result["authorized"])
		self.assertTrue(result["grant_token"])


class TestSetAuthorizationPin(FrappeTestCase):
	"""Setting your own PIN is self-service; setting someone else's is an admin action —
	the same authority as clear_authorization_pin, which is System Manager only.
	"""

	@classmethod
	def setUpClass(cls):
		super().setUpClass()
		make_user(MANAGER, [])
		make_user(OUTSIDER, [])

	def setUp(self):
		frappe.set_user("Administrator")

	def tearDown(self):
		frappe.set_user("Administrator")

	def test_setting_own_pin_does_not_require_system_manager(self):
		pin_store.set_pin(OUTSIDER, GOOD_PIN)
		frappe.set_user(OUTSIDER)

		result = set_authorization_pin(user=OUTSIDER, new_pin=OTHER_PIN, current_pin=GOOD_PIN)

		self.assertTrue(result["success"])

	def test_setting_anothers_pin_without_system_manager_is_denied(self):
		frappe.set_user(OUTSIDER)
		in_test = frappe.flags.in_test
		frappe.flags.in_test = False
		try:
			with self.assertRaises(frappe.PermissionError):
				set_authorization_pin(user=MANAGER, new_pin=OTHER_PIN)
		finally:
			frappe.flags.in_test = in_test

	def test_system_manager_can_set_anothers_pin(self):
		make_user(OUTSIDER, ["System Manager"])
		frappe.set_user(OUTSIDER)
		in_test = frappe.flags.in_test
		frappe.flags.in_test = False
		try:
			result = set_authorization_pin(user=MANAGER, new_pin=OTHER_PIN)
		finally:
			frappe.flags.in_test = in_test

		self.assertTrue(result["success"])


def _hooks_with(name, paths):
	"""frappe.get_hooks, with one key replaced."""
	real = frappe.get_hooks

	def get_hooks(hook=None, *args, **kwargs):
		return paths if hook == name else real(hook, *args, **kwargs)

	return patch("frappe.get_hooks", side_effect=get_hooks)


class TestBootstrapPosRules(FrappeTestCase):
	"""hooks key pos_rules_bootstrap: what another app's rules need on the till."""

	def _initial_data(self, paths, hook=None, shift=True):
		profile = MagicMock()
		profile.name = "POS-A"
		open_shift = {"name": "SHIFT-1", "period_start_date": None, "status": "Open", "pos_profile_doc": profile}
		with (
			_hooks_with("pos_rules_bootstrap", paths),
			patch("frappe.get_attr", return_value=hook or MagicMock()),
			patch.object(bootstrap, "_get_open_shift", return_value=open_shift if shift else None),
			patch.object(bootstrap, "_get_pos_settings", return_value={}),
			patch.object(bootstrap, "_get_payment_methods", return_value=[]),
			patch.object(bootstrap, "_get_authorization_policy", return_value={}),
			patch.object(bootstrap, "_get_authorization_pin_length", return_value=4),
		):
			return bootstrap.get_initial_data()

	def test_bootstrap_pos_rules_empty_without_hook(self):
		self.assertEqual(self._initial_data([])["pos_rules"], {})

	def test_bootstrap_pos_rules_from_hook_for_the_shift_till(self):
		hook = MagicMock(return_value={"minimum_price": True})

		result = self._initial_data(["other_app.bootstrap"], hook)

		self.assertEqual(result["pos_rules"], {"minimum_price": True})
		hook.assert_called_once_with("POS-A")

	def test_bootstrap_pos_rules_not_asked_without_a_shift(self):
		hook = MagicMock()

		result = self._initial_data(["other_app.bootstrap"], hook, shift=False)

		self.assertEqual(result["pos_rules"], {})
		hook.assert_not_called()

	def test_failing_rules_hook_does_not_stop_the_till(self):
		hook = MagicMock(side_effect=ValueError("boom"))
		with patch("frappe.log_error") as log_error:
			result = self._initial_data(["other_app.bootstrap"], hook)

		self.assertEqual(result["pos_rules"], {})
		log_error.assert_called_once()


class _StopAtSave(Exception):
	pass


class _FakeInvoice:
	"""Just enough of a Sales Invoice to reach its first save, which records the flag and stops."""

	def __init__(self, saved_flags):
		self.saved_flags = saved_flags
		self.flags = frappe._dict()
		self.doctype = "Sales Invoice"
		self.items = []
		self.payments = []

	def __getattr__(self, key):
		return None

	def get(self, key, default=None):
		value = getattr(self, key)
		return default if value is None else value

	def update(self, data):
		pass

	def set_missing_values(self, **kwargs):
		pass

	def calculate_taxes_and_totals(self):
		pass

	def save(self):
		self.saved_flags.append(self.flags.get("pos_offline_sync"))
		raise _StopAtSave


class TestOfflineSyncFlag(FrappeTestCase):
	"""Rules that must not refuse a sale already made read flags.pos_offline_sync from the first save on."""

	def _flag_at_first_save(self, invoice, data=None, draft_exists=False):
		saved_flags = []
		with (
			patch("frappe.get_doc", side_effect=lambda *a, **kw: _FakeInvoice(saved_flags)),
			patch.object(frappe.db, "exists", return_value=draft_exists),
			patch("frappe.log_error"),
			patch.object(invoices, "_ensure_offline_uniqueness", return_value={}),
			patch.object(invoices, "_ensure_invoice_customer"),
			patch.object(invoices, "_apply_pos_item_accounting_dimensions"),
			patch.object(invoices, "_apply_pos_sales_team"),
			patch.object(invoices, "_set_payment_accounts"),
			patch.object(invoices, "_validate_customer_for_receivable_payments"),
			patch.object(invoices, "_validate_payment_account_not_debit_to"),
			patch.object(invoices, "_validate_stock_on_invoice"),
			patch.object(invoices, "_auto_set_return_batches"),
			patch.object(invoices, "_should_block", return_value=False),
			self.assertRaises(_StopAtSave),
		):
			invoices.submit_invoice(invoice=json.dumps(invoice), data=json.dumps(data or {}))
		return saved_flags

	def test_offline_id_sets_flag_before_first_save(self):
		self.assertEqual(self._flag_at_first_save({"offline_id": "off-1"}), [True])

	def test_offline_id_in_data_sets_flag_before_first_save(self):
		self.assertEqual(self._flag_at_first_save({}, {"offline_id": "off-1"}), [True])

	def test_offline_sale_on_an_existing_draft_has_the_flag(self):
		flags = self._flag_at_first_save({"name": "SI-1", "offline_id": "off-1"}, draft_exists=True)

		self.assertEqual(flags, [True])

	def test_online_sale_has_no_flag(self):
		self.assertEqual(self._flag_at_first_save({}), [False])
