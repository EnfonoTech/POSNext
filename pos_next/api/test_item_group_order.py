# Copyright (c) 2026, Enfono Technologies and contributors
# See license.txt

"""The item group tabs follow the row order of the POS Profile, not the alphabet."""

from unittest.mock import patch

import frappe
from frappe.tests.utils import FrappeTestCase

from pos_next.api.items import get_item_groups, on_pos_profile_change

PROFILE = "Test Group Order POS"


class TestItemGroupOrder(FrappeTestCase):
	def setUp(self):
		self._clear()

	def tearDown(self):
		self._clear()
		frappe.db.rollback()

	def _clear(self):
		frappe.cache().delete_value(f"pos_item_groups:{PROFILE}")

	def _groups(self, names):
		for idx, name in enumerate(names, start=1):
			frappe.get_doc(
				{
					"doctype": "POS Item Group",
					"parent": PROFILE,
					"parenttype": "POS Profile",
					"parentfield": "item_groups",
					"idx": idx,
					"item_group": name,
				}
			).db_insert()
		profile = frappe._dict(name=PROFILE, selling_price_list=None, custom_only_priced_items=0)
		with (
			patch("pos_next.api.items.frappe.get_cached_doc", return_value=profile),
			patch("pos_next.api.items._get_item_group_with_descendants", side_effect=lambda g: [g]),
		):
			return [g["item_group"] for g in get_item_groups(PROFILE)]

	def test_tabs_follow_the_profile_rows(self):
		self.assertEqual(
			self._groups(["Hot Drinks", "Cold drinks", "Fruits", "Add-ons"]),
			["Hot Drinks", "Cold drinks", "Fruits", "Add-ons"],
		)

	def test_a_group_listed_twice_shows_once_at_its_first_place(self):
		self.assertEqual(self._groups(["Fruits", "Add-ons", "Fruits"]), ["Fruits", "Add-ons"])

	def test_saving_the_profile_drops_the_cached_order(self):
		with patch("pos_next.api.items.frappe.cache") as cache:
			on_pos_profile_change(frappe._dict(name=PROFILE))
		cache.return_value.delete_value.assert_called_once_with(f"pos_item_groups:{PROFILE}")

	def test_the_profile_hook_is_registered(self):
		from pos_next import hooks

		self.assertIn(
			"pos_next.api.items.on_pos_profile_change", hooks.doc_events["POS Profile"]["on_update"]
		)
