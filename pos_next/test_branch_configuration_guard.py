"""Other apps ship a DocType named `Branch Configuration` too: installing must not replace one that holds records."""
from unittest.mock import patch

import frappe
from frappe.tests.utils import FrappeTestCase

from pos_next import install


class TestBranchConfigurationGuard(FrappeTestCase):
	def check(self, module, records):
		with (
			patch.object(install.frappe.db, "get_value", return_value=module),
			patch.object(install.frappe.db, "count", return_value=records),
		):
			install.before_install()

	def test_install_allowed_without_the_doctype(self):
		self.check(None, 0)

	def test_install_allowed_over_our_own_doctype(self):
		self.check("POS Next", 3)

	def test_install_allowed_over_an_empty_doctype_of_another_app(self):
		self.check("Trading", 0)

	def test_install_refused_over_records_of_another_app(self):
		self.assertRaises(frappe.ValidationError, self.check, "Trading", 2)

	def test_hook_is_registered(self):
		self.assertIn("pos_next.install.before_install", frappe.get_hooks("before_install", app_name="pos_next"))
