import { beforeEach, describe, expect, it, vi } from "vitest"
import { isAuthorizationError, retryAfterRefusal } from "@/utils/authorizationError"
import { useAuthorization, useAuthorizationDialog } from "@/composables/useAuthorization"

const bootstrap = vi.hoisted(() => ({ data: null, refresh: null }))
const call = vi.hoisted(() => vi.fn())
vi.mock("@/stores/bootstrap", () => ({ useBootstrapStore: () => bootstrap }))
vi.mock("@/utils/apiWrapper", () => ({ call }))

// what frappe-ui throws for the gate's refusal: the dialog title is not on it
const refusal = () =>
	Object.assign(new Error("ValidationError"), {
		exc_type: "AuthorizationRequiredError",
		messages: ["Close POS Shift requires authorization by: boss@example.com"],
	})

describe("a refusal from rules changed after the till loaded", () => {
	it("is recognised by its exception type", () => {
		expect(isAuthorizationError(refusal())).toBe(true)
	})

	it("reloads the rules and runs the flow once more", async () => {
		const attempt = vi.fn().mockRejectedValueOnce(refusal()).mockResolvedValue("done")
		const refresh = vi.fn()
		expect(await retryAfterRefusal(attempt, refresh)).toBe("done")
		expect(refresh).toHaveBeenCalledTimes(1)
		expect(attempt).toHaveBeenCalledTimes(2)
	})

	it("never loops", async () => {
		const attempt = vi.fn().mockRejectedValue(refusal())
		await expect(retryAfterRefusal(attempt, vi.fn())).rejects.toThrow()
		expect(attempt).toHaveBeenCalledTimes(2)
	})

	it("leaves other failures alone", async () => {
		const attempt = vi.fn().mockRejectedValue(new Error("Insufficient stock"))
		const refresh = vi.fn()
		await expect(retryAfterRefusal(attempt, refresh)).rejects.toThrow("Insufficient stock")
		expect(refresh).not.toHaveBeenCalled()
		expect(attempt).toHaveBeenCalledTimes(1)
	})
})

describe("an approval dialog with no approver", () => {
	const { requireAuthorization } = useAuthorization()
	const dialog = useAuthorizationDialog()

	beforeEach(() => {
		bootstrap.data = { authorization_policy: { "Close POS Shift": true } }
		call.mockReset().mockResolvedValue([])
	})

	it("lets the flow go on when the rule was removed", async () => {
		bootstrap.refresh = vi.fn(async () => {
			bootstrap.data = { authorization_policy: {} }
		})
		const pending = requireAuthorization("Close POS Shift", { pos_profile: "Till 1" })
		expect(await dialog.loadAuthorizers()).toEqual([])
		expect(await pending).toEqual({ grant_token: null, required: false })
		expect(dialog.state.open).toBe(false)
	})

	it("stays open while the rule is still there", async () => {
		bootstrap.refresh = vi.fn()
		requireAuthorization("Close POS Shift", { pos_profile: "Till 1" })
		await dialog.loadAuthorizers()
		expect(dialog.state.open).toBe(true)
		dialog.cancel()
	})
})
