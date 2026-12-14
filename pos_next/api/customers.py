"""
FatehPOS Customer API
Handles customer search, creation, and management for POS operations
"""

import json

import frappe
from frappe import _
from frappe.utils import cint

from pos_next.integrations.registry import (
	after_customer_insert,
	prepare_customer_doc,
	validate_customer_create,
)


def _till_customer_groups(pos_profile):
	"""Customer groups the till may sell to, from the app registering hooks key pos_customer_groups.

	[] (no app, no till, or no restriction) leaves every customer in the list.
	"""
	hooks = frappe.get_hooks("pos_customer_groups")
	if not (hooks and pos_profile):
		return []
	return frappe.get_attr(hooks[-1])(pos_profile) or []


@frappe.whitelist()
def get_customer_scope(pos_profile: str) -> str:
	"""What the till's customer list is filtered by, "" when unrestricted.

	The till keeps its list cached and rebuilds it when this changes.
	"""
	frappe.has_permission("Sales Invoice", "create", throw=True)
	groups = _till_customer_groups(pos_profile)
	if not groups:
		return ""
	default = frappe.get_cached_value("POS Profile", pos_profile, "customer")
	return json.dumps([sorted(groups), default])


@frappe.whitelist()
def get_customers(search_term="", pos_profile=None, limit=20, modified_since=None):
	"""
	Search customers for inline customer selection in POS.

	Args:
	    search_term (str): Search query (name, mobile, or customer ID)
	    pos_profile (str): POS Profile; its allowed customer groups (hook) filter the list,
	        the till's default customer always staying in
	    limit (int): Maximum number of results to return
	    modified_since (str): Fetch customers modified after this timestamp (ISO format)

	Returns:
	    list: List of customer dictionaries with name, customer_name, mobile_no, email_id, disabled
	"""
	try:
		frappe.logger().debug(
			f"get_customers called with search_term={search_term}, pos_profile={pos_profile}, limit={limit}, modified_since={modified_since}"
		)

		filters = {}
		or_filters = []

		if modified_since:
			# Delta sync: include disabled customers so frontend can purge them
			filters["modified"] = [">=", modified_since]
		else:
			# Full fetch: only active customers
			filters["disabled"] = 0

		search_term = (search_term or "").strip()
		if search_term:
			like_term = f"%{search_term}%"
			or_filters = [
				["Customer", "name", "like", like_term],
				["Customer", "customer_name", "like", like_term],
				["Customer", "mobile_no", "like", like_term],
				["Customer", "email_id", "like", like_term],
			]

		groups = _till_customer_groups(pos_profile)
		if groups:
			filters["customer_group"] = ["in", groups]

		customer_limit = limit if limit not in (None, 0) else frappe.db.count("Customer", filters)
		query = {
			"or_filters": or_filters or None,
			"fields": ["name", "customer_name", "mobile_no", "email_id", "disabled"],
		}
		result = frappe.get_all(
			"Customer",
			filters=filters,
			limit=customer_limit,
			order_by="customer_name asc",
			**query,
		)

		# The till's default customer is sold to whatever its group, so it must stay listed
		default = groups and frappe.get_cached_value("POS Profile", pos_profile, "customer")
		if default and all(row.name != default for row in result):
			# same search and disabled/modified filters, without the group
			own = {key: value for key, value in filters.items() if key != "customer_group"}
			own["name"] = default
			result = frappe.get_all("Customer", filters=own, **query) + result
			result = result[: cint(limit) or None]
		frappe.logger().debug(f"get_customers returned {len(result)} customers")
		return result
	except Exception as e:
		frappe.logger().error(f"Error in get_customers: {e!s}")
		frappe.logger().error(frappe.get_traceback())
		frappe.throw(_("Error fetching customers: {0}").format(str(e)))


@frappe.whitelist()
def create_customer(
	customer_name,
	mobile_no=None,
	email_id=None,
	customer_group=None,
	territory=None,
	company=None,
	pos_profile=None,
	custom_governorate=None,
	custom_district=None,
	custom_first_name=None,
	custom_last_name=None,
	custom_is_publish=1,
):
	"""
	Create a new customer from POS.

	Args:
	    customer_name (str): Customer name (required)
	    mobile_no (str): Mobile number (optional)
	    email_id (str): Email address (optional)
	    customer_group (str): Customer group (default: from Selling Settings)
	    territory (str): Territory (default: from Selling Settings)
	    company (str): Company (optional, used to auto-assign loyalty program)
	    pos_profile (str): POS Profile (optional, preferred for context-aware loyalty assignment)
	    custom_governorate (str): Governorate (optional)
	    custom_district (str): District (optional, must belong to the governorate)
	    custom_first_name (str): First name for Magento sync (required when masar_miraaya installed)
	    custom_last_name (str): Last name for Magento sync (required when masar_miraaya installed)
	    custom_is_publish (int): Publish customer to Magento (default 1)

	Returns:
	    dict: Created customer document
	"""
	# Check if user has permission to create customers
	if not frappe.has_permission("Customer", "create"):
		frappe.throw(_("You don't have permission to create customers"), frappe.PermissionError)

	if not customer_name:
		frappe.throw(_("Customer name is required"))

	validate_customer_create(
		customer_name=customer_name,
		email_id=email_id,
		custom_first_name=custom_first_name,
		custom_last_name=custom_last_name,
	)

	loyalty_program = get_default_loyalty_program_from_settings(
		company=company,
		pos_profile=pos_profile,
	)

	# A till limited to some groups must not create a customer it then cannot sell to
	resolved_customer_group = _resolve_leaf_customer_group(customer_group, _till_customer_groups(pos_profile))
	resolved_territory = _resolve_leaf_territory(territory)

	customer = frappe.get_doc(
		{
			"doctype": "Customer",
			"customer_name": customer_name,
			"customer_type": "Individual",
			"customer_group": resolved_customer_group,
			"territory": resolved_territory,
			"mobile_no": mobile_no or "",
			"email_id": email_id or "",
			"loyalty_program": loyalty_program,
			"custom_governorate": custom_governorate or None,
			"custom_district": custom_district or None,
		}
	)

	sync_external_customer = prepare_customer_doc(
		customer,
		custom_first_name=custom_first_name,
		custom_last_name=custom_last_name,
		custom_is_publish=custom_is_publish,
	)

	frappe.flags.pos_next_customer_company = company
	frappe.flags.pos_next_customer_pos_profile = pos_profile
	try:
		customer.insert()
		if sync_external_customer:
			after_customer_insert(
				customer,
				email_id=email_id,
				mobile_no=mobile_no,
				custom_first_name=custom_first_name,
				custom_last_name=custom_last_name,
				custom_is_publish=custom_is_publish,
			)
	finally:
		frappe.flags.pos_next_customer_company = None
		frappe.flags.pos_next_customer_pos_profile = None

	return customer.as_dict()


def _is_leaf_customer_group(name):
	"""True when name exists and is not a group node."""
	if not name:
		return False
	return frappe.db.get_value("Customer Group", name, "is_group") == 0


def _is_leaf_territory(name):
	"""True when name exists and is not a group node."""
	if not name:
		return False
	return frappe.db.get_value("Territory", name, "is_group") == 0


def _resolve_leaf_customer_group(customer_group=None, allowed=None):
	"""
	Resolve a non-group Customer Group for POS creates.

	Selling Settings often defaults to 'All Customer Groups' (is_group=1), which
	ERPNext rejects on Customer.validate. Prefer an explicit leaf, then Selling
	Settings only if it is a leaf, then any leaf group. A non-empty ``allowed``
	restricts every candidate to those groups.
	"""
	candidates = [
		customer_group,
		frappe.db.get_single_value("Selling Settings", "customer_group"),
	]
	for name in candidates:
		if (not allowed or name in allowed) and _is_leaf_customer_group(name):
			return name

	filters = {"is_group": 0}
	if allowed:
		filters["name"] = ["in", allowed]
	leaf = frappe.db.get_value("Customer Group", filters, "name", order_by="lft")
	if leaf:
		return leaf

	if allowed:
		frappe.throw(_("This POS Profile allows no Customer Group that can hold a customer."))
	frappe.throw(_("No non-group Customer Group found. Please create one in Customer Group."))


def _resolve_leaf_territory(territory=None):
	"""Resolve a Territory ERPNext will accept on Customer (prefer non-group)."""
	candidates = [
		territory,
		frappe.db.get_single_value("Selling Settings", "territory"),
	]
	for name in candidates:
		# Territory allows selecting group nodes in some setups; prefer leaves.
		# Non-leaf / missing names fall through to the next candidate or fallback.
		if _is_leaf_territory(name):
			return name

	leaf = frappe.db.get_value("Territory", {"is_group": 0}, "name", order_by="lft")
	if leaf:
		return leaf

	# Last resort — ERPNext ships with this; better than failing create.
	return "All Territories"


def get_default_loyalty_program(company):
	"""
	Get the default loyalty program for a company.
	Prefers programs with auto_opt_in enabled.

	Args:
	    company (str): Company name

	Returns:
	    str: Loyalty program name or None
	"""
	# First try to find a loyalty program with auto_opt_in for the company
	loyalty_program = frappe.db.get_value("Loyalty Program", {"company": company, "auto_opt_in": 1}, "name")

	if loyalty_program:
		return loyalty_program

	# Fallback: any loyalty program for the company
	loyalty_program = frappe.db.get_value("Loyalty Program", {"company": company}, "name")

	return loyalty_program


def auto_assign_loyalty_program(doc, method=None):
	"""
	Auto-assign loyalty program to newly created customers.
	Called as after_insert hook on Customer doctype.

	Uses the default_loyalty_program from POS Settings.
	If no loyalty program is configured in POS Settings, no auto-assignment occurs.

	Args:
	    doc: Customer document
	    method: Hook method name (not used)
	"""
	# Skip if customer already has a loyalty program
	if doc.loyalty_program:
		return

	company, pos_profile = _get_customer_assignment_context()
	loyalty_program = get_default_loyalty_program_from_settings(
		company=company,
		pos_profile=pos_profile,
	)

	if loyalty_program:
		# Use db_set to avoid triggering validate hooks again
		doc.db_set("loyalty_program", loyalty_program, update_modified=False)
		frappe.logger().info(f"Auto-assigned loyalty program '{loyalty_program}' to customer '{doc.name}'")


def _get_customer_assignment_context():
	"""Get company/profile context for customer auto-assignment from the current request."""
	company = getattr(frappe.flags, "pos_next_customer_company", None)
	pos_profile = getattr(frappe.flags, "pos_next_customer_pos_profile", None)

	form_dict = getattr(frappe.local, "form_dict", None)
	if form_dict:
		company = company or form_dict.get("company")
		pos_profile = pos_profile or form_dict.get("pos_profile")

	return company, pos_profile


def get_default_loyalty_program_from_settings(company=None, pos_profile=None):
	"""
	Get the default loyalty program from POS Settings using explicit context.
	Returns a program only when the company/profile context is clear enough to avoid
	assigning the wrong loyalty program.

	Returns:
	    str: Loyalty program name or None if not configured
	"""
	if pos_profile:
		pos_settings = frappe.db.get_value(
			"POS Settings",
			{"enabled": 1, "pos_profile": pos_profile},
			"default_loyalty_program",
		)
		return pos_settings or None

	if not company:
		return None

	pos_settings = frappe.get_all(
		"POS Settings",
		filters={"enabled": 1, "default_loyalty_program": ["is", "set"]},
		fields=["pos_profile", "default_loyalty_program"],
		order_by="modified desc",
	)

	company_programs = []
	for row in pos_settings:
		profile_company = frappe.get_cached_value("POS Profile", row.pos_profile, "company")
		if profile_company == company:
			company_programs.append(row.default_loyalty_program)

	unique_programs = list(dict.fromkeys(program for program in company_programs if program))
	if len(unique_programs) == 1:
		return unique_programs[0]

	return None


@frappe.whitelist()
def get_customer_details(customer):
	"""
	Get detailed customer information.

	Args:
	    customer (str): Customer ID

	Returns:
	    dict: Customer details
	"""
	if not customer:
		frappe.throw(_("Customer is required"))

	return frappe.get_cached_doc("Customer", customer).as_dict()
