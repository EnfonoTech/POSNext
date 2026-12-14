# Copyright (c) 2026, BrainWise and contributors
# For license information, please see license.txt

"""The gate itself — the only place an action is allowed through or refused.

Two entry points, because not every gated action has a document:

* :func:`enforce_document` is a ``doc_events`` hook. It asks the registry which actions
  belong to this doctype, and enforces the ones that fire for this document.
* :func:`enforce_context` is for actions raised from the cart — a discount override, a
  price edit — where no document exists yet.

Both are action-agnostic. Neither knows what a return is.
"""

import frappe
from frappe import _
from frappe.utils import flt, now_datetime

from pos_next.authorization import grants, log, policy, registry

#: Where the client's grant token rides. A transient ``doc.flags`` entry, never a
#: DocField — nothing to persist, redact or leak, and a submission arriving by any other
#: path simply has no flag and is refused.
TOKEN_FLAG = "pos_auth_token"

FIELD_AUTHORIZED_BY = "custom_authorized_by"
FIELD_AUTHORIZED_AT = "custom_authorized_at"

INTERNAL_FLAGS = ("in_install", "in_patch", "in_migrate", "in_import", "in_setup_wizard")


class AuthorizationRequiredError(frappe.ValidationError):
	"""The gate's refusal. The POS knows it by ``exc_type``: the dialog title does not reach
	its request errors.
	"""


def is_internal_context() -> bool:
	return any(bool(frappe.flags.get(flag)) for flag in INTERNAL_FLAGS)


def is_pos_document(doc) -> bool:

	return bool(doc.get("is_pos") or doc.get("pos_profile"))


def enforce_document(doc, method=None):
	"""``doc_events`` entry point. One generic hook line covers every document action."""
	if is_internal_context() or not is_pos_document(doc):
		return

	for action in registry.for_doctype(doc.doctype):
		if action.applies and not action.applies(doc):
			continue

		if action.verify:
			action.verify(doc)

		_enforce(
			action,
			context_from_doc(doc),
			doc.flags.get(TOKEN_FLAG),
			reference=doc.name,
			doc=doc,
		)


def enforce_context(action_name: str, context: dict, token: str | None, reference: str | None = None):
	"""Enforce an action that has no document yet. Returns the grant, or ``None``."""
	action = registry.get(action_name)
	if not action:
		frappe.throw(_("Unknown authorization action {0}").format(action_name))

	return _enforce(action, context or {}, token, reference=reference)


def is_required(action_name: str, pos_profile: str | None = None) -> bool:
	"""Whether a rule currently gates ``action_name`` on this profile."""
	return policy.resolve_rule(action_name, pos_profile) is not None


def context_from_doc(doc) -> dict:
	"""Normalised context for a document-triggered action.

	``amount`` is absolute: return invoices carry a negative ``grand_total``, and the
	binding compares magnitudes so the client and the server agree.
	"""

	as_dict = getattr(doc, "as_dict", None)

	return {
		"doc": as_dict() if callable(as_dict) else dict(doc),
		"pos_profile": doc.get("pos_profile"),
		"customer": doc.get("customer"),
		"return_against": doc.get("return_against"),
		"amount": abs(flt(doc.get("grand_total"))),
	}


def _approver_acts(action, rule, context: dict) -> bool:
	"""Whether the session user, an approver of ``rule``, needs no grant for this act."""
	if not policy.is_listed_approver(rule, frappe.session.user, context):
		return False

	if rule.get("allow_self_approval"):
		return True

	return bool(action.is_own) and not action.is_own(context)


def _enforce(action, context: dict, token: str | None, reference=None, doc=None):
	rule = policy.resolve_rule(action.name, context.get("pos_profile"))
	if not rule:
		return None

	binding = action.binding(context)
	grant = grants.consume(token, action.name, binding, reference) if token else None

	if not grant and action.approver_may_act and _approver_acts(action, rule, context):
		grant = {"approver": frappe.session.user, "binding": binding}

	def _details(of: dict) -> str | None:
		return action.describe(of) if action.describe else None

	if not grant:
		log.record(
			action=action.name,
			result=log.RESULT_DENIED,
			reference=reference,
			pos_profile=context.get("pos_profile"),
			details=_details(binding),
			survive_rollback=True,
		)
		approvers = policy.describe_approvers(rule)
		frappe.throw(
			_("{0} requires authorization by: {1}").format(frappe._(action.name), approvers)
			if approvers
			else _("{0} requires authorization.").format(frappe._(action.name)),
			AuthorizationRequiredError,
			title=_("Authorization Required"),
		)

	if doc is not None:
		doc.set(FIELD_AUTHORIZED_BY, grant["approver"])
		doc.set(FIELD_AUTHORIZED_AT, now_datetime())

	log.record(
		action=action.name,
		approver=grant["approver"],
		result=log.RESULT_GRANTED,
		reference=reference,
		pos_profile=context.get("pos_profile"),
		details=_details(grant["binding"]),
	)

	return grant
