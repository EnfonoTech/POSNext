import { computed, ref, toValue, watch, nextTick, onUnmounted } from "vue";
import { QueuedMutex } from "@/utils/mutex";

/** A scanner sends its keys at most this far apart; a person typing is slower. */
const SCAN_KEY_GAP_MS = 80;
/** Fewer fast characters than this can be two or three keys rolled together by hand. */
const SCAN_MIN_LENGTH = 6;
/** This many digits behind a name are a barcode at any speed (EAN-8 is the shortest retail code). */
const BARCODE_DIGITS_AT_END = /\d{8,}$/;

/** Whether this user left the scanner button on; off when nothing is stored. */
function readScannerChoice(key) {
	try {
		return localStorage.getItem(key) === "1";
	} catch {
		return false;
	}
}

/**
 * Composable for search input, barcode scanning, and auto-add logic.
 *
 * Owns all search-input state, timers, and event handlers with proper
 * concurrency control.  Extracted from ItemsSelector.vue.
 *
 * Concurrency model:
 *   - On Enter (or auto-add timeout), the barcode is **snapshotted** from the
 *     DOM input immediately, then the input is cleared so the next scan starts
 *     into a clean field.
 *   - The snapshot is pushed into a {@link QueuedMutex}-backed queue
 *     (`processBarcodeScan`), which processes barcode lookups sequentially.
 *   - This guarantees no barcode is ever lost, even when scanning different
 *     items faster than the API can respond (~50 ms between scans).
 *   - The visible results are snapshotted with the barcode, so a name search
 *     that misses as a barcode can still add its single visible result.
 *
 * @param {Object} options
 * @param {Object} options.itemStore          - Pinia item-search store
 * @param {(item: Object, autoAdd: boolean) => boolean} options.onItemFound
 *        Component's selectItem(). Returns true if item was accepted.
 * @param {Object} options.showWarning        - useToast().showWarning
 * @param {import('vue').Ref<boolean>} options.isAnyDialogOpen
 * @param {string|null} [options.user]        - Session user the scanner button is remembered for
 * @param {import('vue').Ref<boolean>} [options.scannerOnByDefault]
 *        POS Profile setting: every start of the till turns the scanner and auto-add on
 */
export function useSearchInput({
	itemStore,
	onItemFound,
	showWarning,
	isAnyDialogOpen,
	user,
	scannerOnByDefault,
}) {
	const scannerKey = `pos_next_barcode_scanner:${user || "guest"}`;
	const scannerWasOn = readScannerChoice(scannerKey);

	// --- Reactive state (exposed) ---
	const searchInputRef = ref(null);
	const scannerEnabled = ref(scannerWasOn);
	const autoAddEnabled = ref(scannerWasOn);
	// Result highlighted with the arrow keys (-1 = none)
	const highlightedIndex = ref(-1);
	const highlightedCode = computed(
		() => itemStore.filteredItems?.[highlightedIndex.value]?.item_code ?? null
	);

	// --- Internal (non-reactive) ---
	let autoSearchTimer = null;
	// The characters that arrived at scanner speed at the end of the box: where they start, and the last input seen
	let fastRunStart = 0;
	let lastValue = "";
	let lastInputAt = Number.NEGATIVE_INFINITY;
	const barcodeQueue = new QueuedMutex({ timeout: 10000, name: "BarcodeSearch" });

	// ---- Timer helpers ----

	function clearAutoSearchTimer() {
		if (autoSearchTimer) {
			clearTimeout(autoSearchTimer);
			autoSearchTimer = null;
		}
	}

	// ---- Typing or scanning ----

	const isNumber = (value) => /^\d+$/.test(value.trim());

	function resetFastRun(value = "") {
		lastValue = value;
		fastRunStart = value.length;
		lastInputAt = Number.NEGATIVE_INFINITY;
	}

	function trackFastRun(value, at) {
		const appended = value.length > lastValue.length && value.startsWith(lastValue);
		if (!appended) {
			fastRunStart = 0;
		} else if (at - lastInputAt > SCAN_KEY_GAP_MS) {
			fastRunStart = lastValue.length;
		}
		lastValue = value;
		lastInputAt = at;
	}

	/** The scan at the end of the box, without a name typed before it; "" when the box holds only typing or digits. */
	function scannedPart(value) {
		if (value !== lastValue || isNumber(value)) return "";
		const run = value.slice(fastRunStart).trim();
		const fast = run.length >= SCAN_MIN_LENGTH ? run : "";
		const digits = value.trim().match(BARCODE_DIGITS_AT_END)?.[0] ?? "";
		return digits.length > fast.length ? digits : fast;
	}

	// ---- Focus ----

	function focusSearchInput() {
		nextTick(() => {
			if (searchInputRef.value) {
				searchInputRef.value.focus();
			}
		});
	}

	// ---- Clear ----

	/** Atomic clear: timer -> store -> DOM input.value -> refocus */
	function clearSearchAndResetInput() {
		clearAutoSearchTimer();
		highlightedIndex.value = -1;
		itemStore.clearSearch();
		resetFastRun();
		if (searchInputRef.value) {
			searchInputRef.value.value = "";
		}
		if (scannerEnabled.value || autoAddEnabled.value) {
			focusSearchInput();
		}
	}

	// ---- Event handlers ----

	function handleKeyDown(event) {
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			const count = itemStore.searchTerm?.trim() ? itemStore.filteredItems?.length || 0 : 0;
			if (!count) return;
			event.preventDefault();
			const step = event.key === "ArrowDown" ? 1 : -1;
			highlightedIndex.value = Math.min(count - 1, Math.max(0, highlightedIndex.value + step));
			return;
		}
		if (event.key === "Escape") {
			clearSearchAndResetInput();
			return;
		}
		if (event.key === "Enter") {
			event.preventDefault();
			clearAutoSearchTimer();

			// Snapshot the barcode and the visible results NOW, before anything overwrites them
			const barcode = searchInputRef.value?.value?.trim() || itemStore.searchTerm?.trim();
			const scan = scannedPart(searchInputRef.value?.value ?? "");
			const visibleItems = itemStore.searchTerm?.trim() ? [...(itemStore.filteredItems || [])] : [];
			const highlighted = visibleItems[highlightedIndex.value];
			if (barcode) {
				// Clear input immediately so next scan starts clean
				clearSearchAndResetInput();

				// Highlighted result: add it directly
				if (highlighted) {
					onItemFound(highlighted, false);
					focusSearchInput();
					return;
				}

				// Queue the search with the captured barcode
				processBarcodeScan(barcode, autoAddEnabled.value, visibleItems, scan);
			}
			return;
		}
		// All other keys: no special handling needed.
		// Dead scanner-speed-detection code removed.
	}

	/**
	 * Handles the `input` event on the search <input>.
	 *
	 * Two independent timers exist by design:
	 *   1. itemStore.setSearchTerm() triggers the store's own debounce for
	 *      updating the displayed item grid.
	 *   2. autoSearchTimer (500 ms) triggers auto-add behaviour — completely
	 *      separate from display. It runs for a scan or a plain number, never
	 *      for a name typed by hand: that stays in the box as a search.
	 */
	function handleSearchInput(event) {
		const value = event.target.value;

		trackFastRun(value, event.timeStamp || performance.now());

		// Guard: ignore stale empty events after search was already cleared
		if (!value && !itemStore.searchTerm) {
			return;
		}

		itemStore.setSearchTerm(value);
		highlightedIndex.value = -1;

		clearAutoSearchTimer();

		// Auto-add: 500 ms after the last key of a scan (or of a typed number), trigger barcode search
		const scan = scannedPart(value);
		if (autoAddEnabled.value && (scan || isNumber(value))) {
			autoSearchTimer = setTimeout(() => {
				itemStore.clearSearch();
				resetFastRun();
				if (searchInputRef.value) searchInputRef.value.value = "";
				processBarcodeScan(value.trim(), true, [], scan);
			}, 500);
		}
	}

	/** Clicking the search input selects its text so the next scan or typing replaces it. */
	function handleSearchClick() {
		searchInputRef.value?.select();
	}

	/**
	 * Queue a barcode scan for sequential processing.
	 *
	 * The barcode string is already captured (snapshotted) by the caller —
	 * it is never read from shared state here. The {@link QueuedMutex}
	 * ensures scans execute one at a time so every scan is resolved before
	 * the next begins, preventing double-adds and lost barcodes.
	 *
	 * Lookup: exact barcode match via `itemStore.searchByBarcode()`.
	 * If the barcode is not found, adds the single visible result; with several
	 * results it restores the query and asks the cashier to pick; otherwise
	 * shows a "not found" warning.
	 *
	 * @param {string}  barcode      - Pre-captured barcode value
	 * @param {boolean} forceAutoAdd - When true, item is added without user click
	 * @param {Array}   [visibleItems] - Results that were visible when Enter was pressed
	 * @param {string}  [scan]       - The scanned end of `barcode`, tried when the whole text is no barcode:
	 *                                 a scan that landed behind a name typed by hand
	 */
	function processBarcodeScan(barcode, forceAutoAdd, visibleItems = [], scan = "") {
		const shouldAutoAdd = forceAutoAdd || (scannerEnabled.value && autoAddEnabled.value);

		barcodeQueue.withLock(async () => {
			for (const code of new Set([barcode, scan || barcode])) {
				try {
					const item = await itemStore.searchByBarcode(code);
					if (item) {
						onItemFound(item, shouldAutoAdd);
						focusSearchInput();
						return;
					}
				} catch (error) {
					console.error("Barcode API error:", error);
				}
			}

			// Barcode not found — fall back to the results snapshotted on Enter
			if (visibleItems.length === 1) {
				onItemFound(visibleItems[0], false);
				focusSearchInput();
				return;
			}
			if (visibleItems.length > 1) {
				// Restore the query unless a new scan has started
				if (!searchInputRef.value?.value && !itemStore.searchTerm) {
					itemStore.setSearchTerm(barcode);
					if (searchInputRef.value) searchInputRef.value.value = barcode;
					resetFastRun(barcode); // the next scan starts behind it
				}
				showWarning(
					__("No barcode matches «{0}». Pick from the results or scan the barcode again.", [
						barcode,
					])
				);
				focusSearchInput();
				return;
			}
			showWarning(__("No item matches «{0}». Search by name or scan the barcode again.", [barcode]));
			focusSearchInput();
		});
	}

	// ---- Toggles ----

	function toggleBarcodeScanner() {
		scannerEnabled.value = !scannerEnabled.value;

		if (scannerEnabled.value) {
			autoAddEnabled.value = true;
			focusSearchInput();
		} else {
			autoAddEnabled.value = false;
		}
	}

	function toggleAutoAdd() {
		autoAddEnabled.value = !autoAddEnabled.value;

		if (autoAddEnabled.value && !scannerEnabled.value) {
			scannerEnabled.value = true;
		}

		if (!autoAddEnabled.value) {
			clearAutoSearchTimer();
		}

		if (autoAddEnabled.value) {
			focusSearchInput();
		}
	}

	watch(
		scannerEnabled,
		(on) => {
			try {
				localStorage.setItem(scannerKey, on ? "1" : "0");
			} catch {
				// Storage blocked: the choice lasts for this session only
			}
		},
		{ flush: "sync" }
	);

	// The profile can arrive after the till has opened. A cashier may still switch it off until the next start.
	watch(
		() => Boolean(toValue(scannerOnByDefault)),
		(on) => {
			if (!on) return;
			scannerEnabled.value = true;
			autoAddEnabled.value = true;
		},
		{ immediate: true, flush: "sync" }
	);

	// ---- Scans typed while the search box has no focus ----
	// A USB scanner types into whatever has focus. Printing, a closed dialog or a click on the page takes the
	// focus away, so the first character of a scan moves it back; the browser then types it into the box.
	function catchStrayScan(event) {
		if (!scannerEnabled.value || isAnyDialogOpen.value) return;
		if (event.ctrlKey || event.metaKey || event.altKey) return;
		if (event.key.length !== 1 || event.key === " ") return;
		const active = document.activeElement;
		if (active?.isContentEditable || active?.matches?.("input, textarea, select")) return;
		searchInputRef.value?.focus();
	}
	document.addEventListener("keydown", catchStrayScan, true);

	// ---- Dialog-close watcher ----
	// Refocuses the search bar when all dialogs close (scanner/auto-add modes)
	const stopDialogWatcher = watch(isAnyDialogOpen, (isOpen, wasOpen) => {
		if (wasOpen && !isOpen && (scannerEnabled.value || autoAddEnabled.value)) {
			focusSearchInput();
		}
	});

	// ---- Cleanup ----
	function cleanup() {
		clearAutoSearchTimer();
		stopDialogWatcher();
		document.removeEventListener("keydown", catchStrayScan, true);
	}

	onUnmounted(cleanup);

	return {
		// State
		searchInputRef,
		scannerEnabled,
		autoAddEnabled,
		highlightedIndex,
		highlightedCode,

		// Event handlers
		handleSearchInput,
		handleKeyDown,
		handleSearchClick,

		// Toggles
		toggleBarcodeScanner,
		toggleAutoAdd,

		// Utilities
		focusSearchInput,
		clearSearchAndResetInput,
		cleanup,
	};
}
