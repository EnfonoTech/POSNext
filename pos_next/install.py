"""
Installation and Migration hooks for FatehPOS

This module relies on Frappe's fixture system for:
- Custom fields (custom_field.json)
- Roles (role.json)
- Custom DocPerm (custom_docperm.json)
- Print formats (print_format.json)

The fixtures are defined in hooks.py and synced automatically during install/migrate.
This module handles post-fixture tasks like setting defaults and clearing cache.
"""

import logging

import frappe

# Configure logger
logger = logging.getLogger(__name__)


def ensure_custom_fields(quiet=False):
	"""Create the POS Profile switch that makes the price list drive the menu.

	Default 0 — OFF. POSNext runs for clients whose catalogues predate any price list;
	switching their tills to a shorter menu unasked would be an outage of our making.
	Idempotent, and wired to after_migrate so it survives a field being deleted by hand.
	"""
	from frappe.custom.doctype.custom_field.custom_field import create_custom_fields

	create_custom_fields(
		{
			"POS Profile": [
				{
					"fieldname": "custom_only_priced_items",
					"label": "Show Only Items With a Price",
					"fieldtype": "Check",
					"default": "0",
					"insert_after": "selling_price_list",
					"description": (
						"Hide items that have no usable price in the selected Price List. "
						"A manager puts an item on this till's menu by giving it a price, "
						"and removes it by removing the price. Items priced at zero are "
						"hidden too — a zero-priced button rings up free."
					),
				}
			]
		},
		ignore_validate=True,
		update=True,
	)
	if not quiet:
		log_message("FatehPOS: POS Profile custom fields ensured", level="info")


def before_install():
	"""Stop the install when it would replace a `Branch Configuration` another app has records in.

	Other apps ship a DocType of that name and Frappe keeps one per name, so the app synced last
	replaces its fields and controller. An empty one is safe to replace.
	"""
	module = frappe.db.get_value("DocType", "Branch Configuration", "module")
	if not module or module == "POS Next":
		return
	records = frappe.db.count("Branch Configuration")
	if records:
		frappe.throw(
			frappe._(
				"POS Next cannot be installed: Branch Configuration has {0} records from the module {1}, and installing would replace it."
			).format(records, module)
		)


def after_install():
	"""Hook that runs after app installation"""
	try:
		log_message("FatehPOS: Running post-install setup", level="info")

		ensure_custom_fields()

		# Setup default print format for POS Profiles
		setup_default_print_format()

		# Clear cache to ensure changes take effect
		frappe.clear_cache()
		frappe.db.commit()

		log_message("FatehPOS: Installation completed successfully", level="success")
	except Exception as e:
		frappe.db.rollback()
		frappe.log_error(title="FatehPOS Installation Error", message=frappe.get_traceback())
		log_message(f"FatehPOS: Installation error - {e!s}", level="error")
		raise


def after_migrate():
	"""Hook that runs after bench migrate"""
	try:
		# Reclaim POS Settings if ERPNext re-imported its Single on top of ours.
		# Must run in after_migrate (not as a one-shot patch) because ERPNext's
		# doctype sync runs after pos_next's and would overwrite anything we did
		# during pre/post-model-sync.
		reclaim_pos_settings_doctype(quiet=True)

		ensure_custom_fields(quiet=True)

		# Setup default print format
		setup_default_print_format(quiet=True)

		# Clear cache
		frappe.clear_cache()
		frappe.db.commit()

		log_message("FatehPOS: Migration completed successfully", level="success")
	except Exception as e:
		frappe.db.rollback()
		frappe.log_error(title="FatehPOS Migration Error", message=frappe.get_traceback())
		log_message(f"FatehPOS: Migration error - {str(e)}", level="error")
		raise


def setup_default_print_format(quiet=False):
	"""
	Set POS Next Receipt as default print format for POS Profiles if not already set.

	Args:
		quiet (bool): If True, suppress detailed logs
	"""
	try:
		# Check if the print format exists
		if not frappe.db.exists("Print Format", "POS Next Receipt"):
			if not quiet:
				log_message(
					"POS Next Receipt print format not found, skipping default setup", level="warning"
				)
			return

		# Get all POS Profiles without a print format
		pos_profiles = frappe.get_all(
			"POS Profile", filters={"print_format": ["in", ["", None]]}, fields=["name"]
		)

		if pos_profiles:
			updated_count = 0
			for profile in pos_profiles:
				try:
					frappe.db.set_value(
						"POS Profile", profile.name, "print_format", "POS Next Receipt", update_modified=False
					)
					if not quiet:
						log_message(f"Set default print format for: {profile.name}", level="info", indent=1)
					updated_count += 1
				except Exception as e:
					log_message(
						f"Error updating POS Profile {profile.name}: {str(e)}", level="error", indent=1
					)

			if updated_count > 0 and not quiet:
				log_message(
					f"Updated {updated_count} POS Profile(s) with default print format", level="success"
				)

	except Exception as e:
		log_message(f"Error setting up default print format: {str(e)}", level="error")
		frappe.log_error(title="Default Print Format Setup Error", message=frappe.get_traceback())


def log_message(message, level="info", indent=0):
	"""
	Standardized logging function with consistent formatting.

	Args:
		message (str): The message to log
		level (str): Log level - info, success, warning, error
		indent (int): Indentation level (0, 1, 2, etc.)
	"""
	indent_str = "  " * indent

	prefixes = {
		"info": "[INFO]",
		"success": "[SUCCESS]",
		"warning": "[WARNING]",
		"error": "[ERROR]",
	}

	prefix = prefixes.get(level, "[INFO]")
	formatted_message = f"{indent_str}{prefix} {message}"

	# Print to console
	print(formatted_message)

	# Also log to frappe logger
	if level == "error":
		logger.error(message)
	elif level == "warning":
		logger.warning(message)
	else:
		logger.info(message)



def _snapshot_pos_settings_rows():
	"""Read every POS Settings row before the table is dropped."""
	try:
		if not frappe.db.table_exists("POS Settings"):
			return []
		return frappe.db.sql("SELECT * FROM `tabPOS Settings`", as_dict=True) or []
	except Exception:
		frappe.log_error(frappe.get_traceback(), "POS Settings snapshot failed")
		return []


def _restore_pos_settings_rows(rows, quiet=False):
	"""Re-insert preserved rows into the reclaimed table.

	Only columns that exist in the reclaimed schema are written, so a shape
	change between versions degrades to a partial restore instead of an error.
	"""
	if not rows:
		return
	try:
		columns = {c.get("Field") for c in frappe.db.sql("SHOW COLUMNS FROM `tabPOS Settings`", as_dict=True)}
		restored = 0
		for row in rows:
			payload = {k: v for k, v in row.items() if k in columns and v is not None}
			if not payload.get("name"):
				continue
			placeholders = ", ".join(["%s"] * len(payload))
			fields = ", ".join(f"`{k}`" for k in payload)
			frappe.db.sql(
				f"INSERT INTO `tabPOS Settings` ({fields}) VALUES ({placeholders})",
				tuple(payload.values()),
			)
			restored += 1
		frappe.db.commit()
		if not quiet:
			log_message(f"Restored {restored} POS Settings row(s)", level="success", indent=1)
	except Exception:
		frappe.log_error(frappe.get_traceback(), "POS Settings restore failed")


def reclaim_pos_settings_doctype(quiet=False):
	"""Reclaim the `POS Settings` DocType from ERPNext.

	ERPNext ships a Single `POS Settings` (module Accounts) with only
	`invoice_fields` and `pos_search_fields`. FatehPOS ships its own
	non-Single `POS Settings` (module POS Next) with per-profile config
	and a `barcode_rules` child table. Because ERPNext is in our
	`required_apps` its doctype sync runs after ours during `bench
	migrate`, so its JSON wins on disk unless we re-install our version
	after both apps have finished syncing.

	Runs from `after_migrate`. Idempotent: if the live doctype already
	belongs to this app (module == 'POS Next' and not Single), exits
	without touching anything.
	"""
	if not frappe.db.exists("DocType", "POS Settings"):
		if not quiet:
			log_message("POS Settings DocType missing, skipping reclaim", level="warning")
		return

	row = frappe.db.get_value("DocType", "POS Settings", ["module", "issingle"], as_dict=True)
	if row and row.module == "POS Next" and not row.issingle:
		if not quiet:
			log_message("POS Settings already owned by FatehPOS, nothing to reclaim", level="info")
		return

	if not quiet:
		log_message(
			f"Reclaiming POS Settings DocType (was module={row.module if row else '?'}, "
			f"issingle={row.issingle if row else '?'})",
			level="warning",
		)

	# Preserve existing per-profile settings — the table is about to be dropped.
	# Without this, every migrate that hits this path silently wipes the site's
	# POS configuration (tax_inclusive, silent-print printer, and friends).
	preserved_rows = _snapshot_pos_settings_rows()

	try:
		# Commit any open transaction first — DROP TABLE is DDL and would
		# otherwise trigger ImplicitCommitError under Frappe's safety check.
		frappe.db.commit()
		frappe.db.sql("DROP TABLE IF EXISTS `tabPOS Settings`")
		frappe.db.commit()
		frappe.db.sql("DELETE FROM `tabSingles` WHERE doctype = 'POS Settings'")
		frappe.db.sql("DELETE FROM `tabDocField` WHERE parent = 'POS Settings'")
		frappe.db.sql("DELETE FROM `tabDocPerm` WHERE parent = 'POS Settings'")
		frappe.db.sql("DELETE FROM `tabDocType` WHERE name = 'POS Settings'")
		frappe.db.commit()
		log_message("Dropped legacy POS Settings meta + table", level="info", indent=1)
	except Exception:
		frappe.log_error(
			title="POS Settings Reclaim Error",
			message="Failed to drop legacy POS Settings\n\n" + frappe.get_traceback(),
		)
		raise

	try:
		frappe.reload_doc("pos_next", "doctype", "pos_settings", force=True)
		frappe.reload_doc("pos_next", "doctype", "pos_barcode_rules", force=True)
		frappe.reload_doc("pos_next", "doctype", "pos_allowed_locale", force=True)
		frappe.db.commit()
		_restore_pos_settings_rows(preserved_rows, quiet=quiet)
	except Exception:
		frappe.log_error(
			title="POS Settings Reclaim Error",
			message="Failed to reload pos_next doctypes\n\n" + frappe.get_traceback(),
		)
		raise

	after = frappe.db.get_value("DocType", "POS Settings", ["module", "issingle"], as_dict=True)
	if not after or after.module != "POS Next" or after.issingle:
		frappe.log_error(
			title="POS Settings Reclaim Error",
			message=(
				f"Reclaim ran but doctype still wrong: {after}. "
				"ERPNext may be re-importing POS Settings later in the migration."
			),
		)
		log_message(f"Reclaim verification FAILED — doctype is now {after}", level="error")
		return

	if not quiet:
		log_message(
			f"POS Settings reclaimed (module={after.module}, issingle={after.issingle})",
			level="success",
		)
