# Copyright (c) 2025, BrainWise and contributors
# For license information, please see license.txt

import unittest
from unittest.mock import MagicMock, Mock, patch

import frappe

from pos_next.api.customers import (
	_get_customer_assignment_context,
	create_customer,
	get_customer_scope,
	get_customers,
	get_default_loyalty_program_from_settings,
)


class TestCustomersAPI(unittest.TestCase):
	@patch("pos_next.api.customers.frappe.logger")
	@patch("pos_next.api.customers.frappe.get_all")
	@patch("pos_next.api.customers.frappe.db", new_callable=MagicMock)
	def test_get_customers_applies_search_term_filters(self, mock_db, mock_get_all, mock_logger):
		mock_logger.return_value = Mock()
		mock_get_all.return_value = []

		get_customers(search_term="john", limit=10)

		mock_get_all.assert_called_once()
		kwargs = mock_get_all.call_args.kwargs
		self.assertEqual(kwargs["filters"], {"disabled": 0})
		self.assertEqual(
			kwargs["or_filters"],
			[
				["Customer", "name", "like", "%john%"],
				["Customer", "customer_name", "like", "%john%"],
				["Customer", "mobile_no", "like", "%john%"],
				["Customer", "email_id", "like", "%john%"],
			],
		)

	@patch("pos_next.api.customers.frappe.db", new_callable=MagicMock)
	def test_get_default_loyalty_program_from_settings_uses_explicit_pos_profile(self, mock_db):
		mock_db.get_value.return_value = "LOYALTY-A"

		result = get_default_loyalty_program_from_settings(pos_profile="POS-A")

		self.assertEqual(result, "LOYALTY-A")
		mock_db.get_value.assert_called_once_with(
			"POS Settings",
			{"enabled": 1, "pos_profile": "POS-A"},
			"default_loyalty_program",
		)

	@patch("pos_next.api.customers.frappe.get_cached_value")
	@patch("pos_next.api.customers.frappe.get_all")
	def test_get_default_loyalty_program_from_settings_skips_ambiguous_company_context(
		self,
		mock_get_all,
		mock_get_cached_value,
	):
		mock_get_all.return_value = [
			Mock(pos_profile="POS-1", default_loyalty_program="LOYALTY-A"),
			Mock(pos_profile="POS-2", default_loyalty_program="LOYALTY-B"),
		]
		mock_get_cached_value.side_effect = ["Company A", "Company A"]

		result = get_default_loyalty_program_from_settings(company="Company A")

		self.assertIsNone(result)

	@patch(
		"pos_next.api.customers.frappe.local",
		new=Mock(form_dict={"company": "Company A", "pos_profile": "POS-A"}),
	)
	@patch(
		"pos_next.api.customers.frappe.flags",
		new=Mock(pos_next_customer_company=None, pos_next_customer_pos_profile=None),
	)
	def test_get_customer_assignment_context_uses_request_context(self):
		company, pos_profile = _get_customer_assignment_context()

		self.assertEqual(company, "Company A")
		self.assertEqual(pos_profile, "POS-A")

	@patch(
		"pos_next.api.customers.frappe.flags",
		new=Mock(pos_next_customer_company=None, pos_next_customer_pos_profile=None),
	)
	@patch("pos_next.api.customers.frappe.get_doc")
	@patch("pos_next.api.customers.get_default_loyalty_program_from_settings")
	@patch("pos_next.api.customers.frappe.has_permission")
	def test_create_customer_uses_pos_profile_for_loyalty_assignment(
		self,
		mock_has_permission,
		mock_get_loyalty,
		mock_get_doc,
	):
		mock_has_permission.return_value = True
		mock_get_loyalty.return_value = "LOYALTY-A"

		customer_doc = Mock()
		customer_doc.as_dict.return_value = {"name": "CUST-0001", "loyalty_program": "LOYALTY-A"}
		mock_get_doc.return_value = customer_doc

		result = create_customer(
			customer_name="John Doe",
			customer_group="Individual",
			territory="All Territories",
			pos_profile="POS-A",
		)

		mock_get_loyalty.assert_called_once_with(company=None, pos_profile="POS-A")
		customer_doc.insert.assert_called_once_with()
		self.assertEqual(result["loyalty_program"], "LOYALTY-A")


GROUPS = ["Retail", "Retail Branch"]


def _row(name, group):
	return frappe._dict(name=name, customer_name=name, customer_group=group, disabled=0)


class TestTillCustomerGroups(unittest.TestCase):
	"""hooks key pos_customer_groups: another app says which groups a till may sell to."""

	ROWS = (_row("Anna", "Retail"), _row("Ben", "Wholesale"), _row("Walk In", "Wholesale"))

	def _list(self, groups=None, default="Walk In", **kwargs):
		"""get_customers over ROWS; groups None = no app registers the hook."""

		def get_all(doctype, filters=None, or_filters=None, limit=None, **kw):
			rows = self.ROWS
			group = filters.get("customer_group")
			if group:
				rows = [r for r in rows if r.customer_group in group[1]]
			if filters.get("name"):
				rows = [r for r in rows if r.name == filters["name"]]
			if or_filters:
				term = or_filters[0][3].strip("%").lower()
				rows = [r for r in rows if term in r.name.lower()]
			return list(rows)[: int(limit or 0) or None]

		self.hook = MagicMock(return_value=groups)
		real_hooks = frappe.get_hooks

		def get_hooks(name=None, *args, **kw):
			if name == "pos_customer_groups":
				return [] if groups is None else ["other_app.allowed_groups"]
			return real_hooks(name, *args, **kw)

		with (
			patch("frappe.get_hooks", side_effect=get_hooks),
			patch("frappe.get_attr", return_value=self.hook),
			patch("frappe.get_all", side_effect=get_all),
			patch("frappe.get_cached_doc", return_value=frappe._dict(customer=default)),
			patch("frappe.get_cached_value", return_value=default),
			patch("frappe.db", new_callable=MagicMock) as db,
		):
			db.count.return_value = len(self.ROWS)
			return [r.name for r in get_customers(pos_profile="POS-A", **kwargs)]

	def test_groups_from_hook_filter_customers(self):
		self.assertEqual(self._list(GROUPS), ["Walk In", "Anna"])
		self.hook.assert_called_once_with("POS-A")

	def test_no_hook_no_filter(self):
		self.assertEqual(self._list(None), ["Anna", "Ben", "Walk In"])

	def test_empty_hook_result_no_filter(self):
		self.assertEqual(self._list([]), ["Anna", "Ben", "Walk In"])

	def test_default_customer_listed_when_search_matches_it(self):
		self.assertEqual(self._list(GROUPS, search_term="walk"), ["Walk In"])

	def test_default_customer_not_listed_when_search_does_not_match(self):
		self.assertEqual(self._list(GROUPS, search_term="ann"), ["Anna"])

	def test_default_customer_keeps_its_place_within_the_limit(self):
		self.assertEqual(self._list(GROUPS, limit="1"), ["Walk In"])

	def _scope(self, groups, default="Walk In"):
		with (
			patch("pos_next.api.customers._till_customer_groups", return_value=groups),
			patch("frappe.get_cached_value", return_value=default),
			patch("frappe.has_permission", return_value=True),
		):
			return get_customer_scope(pos_profile="POS-A")

	def test_scope_is_empty_without_a_restriction(self):
		self.assertEqual(self._scope([]), "")

	def test_scope_changes_with_the_groups_and_the_default_customer(self):
		self.assertEqual(self._scope(GROUPS), self._scope(list(reversed(GROUPS))))
		self.assertNotEqual(self._scope(GROUPS), self._scope(["Retail"]))
		self.assertNotEqual(self._scope(GROUPS), self._scope(GROUPS, default="Anna"))

	def _create(self, requested, allowed, leaves, settings_default="Wholesale"):
		"""The customer_group create_customer inserts at a till limited to ``allowed``."""

		def get_value(doctype, filters, fieldname=None, **kw):
			if fieldname == "is_group":
				return 0 if filters in leaves else 1
			names = filters.get("name", ["in", leaves])[1]
			return next((leaf for leaf in leaves if leaf in names), None)

		customer = Mock()
		with (
			patch("pos_next.api.customers._till_customer_groups", return_value=allowed),
			patch("pos_next.api.customers.get_default_loyalty_program_from_settings", return_value=None),
			patch("frappe.has_permission", return_value=True),
			patch("frappe.get_doc", return_value=customer) as get_doc,
			patch("frappe.db", new_callable=MagicMock) as db,
		):
			db.get_single_value.return_value = settings_default
			db.get_value.side_effect = get_value
			create_customer(customer_name="New", customer_group=requested, territory="T", pos_profile="POS-A")
		return get_doc.call_args.args[0]["customer_group"]

	def test_till_created_customer_gets_an_allowed_group(self):
		leaves = ["Wholesale", "Retail Branch"]
		self.assertEqual(self._create("Wholesale", GROUPS, leaves), "Retail Branch")
		self.assertEqual(self._create(None, GROUPS, leaves), "Retail Branch")

	def test_till_created_customer_keeps_an_allowed_choice(self):
		leaves = ["Wholesale", "Retail Branch", "Retail"]
		self.assertEqual(self._create("Retail", GROUPS, leaves), "Retail")

	def test_till_without_restriction_keeps_the_choice(self):
		self.assertEqual(self._create("Wholesale", [], ["Wholesale"]), "Wholesale")

	def test_no_allowed_leaf_group_is_refused(self):
		with self.assertRaises(frappe.ValidationError):
			self._create(None, GROUPS, ["Wholesale"])
