/**
 * Last known server settings of a POS Profile, for a start without internet.
 * Kept in localStorage: small, and readable even when the offline worker is down.
 */

const cacheKey = (name, profile) => `pos_next_${name}::${profile}`;

export function rememberForProfile(name, profile, value) {
	if (!profile) return;
	try {
		localStorage.setItem(cacheKey(name, profile), JSON.stringify(value));
	} catch {
		// Storage full or blocked: selling online still works
	}
}

export function recallForProfile(name, profile) {
	try {
		return JSON.parse(localStorage.getItem(cacheKey(name, profile)));
	} catch {
		return null;
	}
}
