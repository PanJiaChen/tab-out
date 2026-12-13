# Tab Out

Tab Out is a Chrome extension that helps users inspect, group, and clean up their open browser tabs from the new tab page.

## Language

**Live Tab**:
A tab whose page is still loaded and may still execute work. This includes both active and background tabs.
_Avoid_: using active/background as separate resource states

**Active Tab**:
A live tab that is currently selected in its Chrome window. This is a focus state, not a separate resource state.
_Avoid_: active page, unactive tab

**Background Tab**:
A live tab that is open but not currently selected in its Chrome window. It may still run JavaScript, play audio, receive network updates, and hold page state.
_Avoid_: unactive tab, inactive tab

**Sleeping Tab**:
A tab whose page contents have been released from memory by Chrome and will reload when selected again.
_Avoid_: unactive tab, inactive tab, closed tab

**Freed Feedback**:
A short-lived UI feedback state for a sleeping tab that Tab Out just put to sleep with `chrome.tabs.discard()`. It is not a separate Chrome resource state and should collapse back to Sleeping after the brief feedback window or when the tab becomes live again.
_Avoid_: freed tab as a long-term state, freed memory amount, exact memory saved

**Frozen Tab**:
A tab whose page contents remain in memory, but Chrome has paused task execution to reduce background work.
_Avoid_: sleeping tab, discarded tab, closed tab

**Sleep Tabs / Free Memory**:
The cleanup action that calls `chrome.tabs.discard()` on eligible tabs. Prefer user-facing action copy such as "Sleep N inactive tabs" over "Close all" or exact memory promises.
_Avoid_: close all, kill tabs, free X MB

**System Memory Snapshot**:
A point-in-time reading of device-wide physical memory from `chrome.system.memory.getInfo()`, including total and available capacity. It is not Chrome's own memory usage.
_Avoid_: Chrome memory, browser memory, tab memory

**Tab Search**:
A local search over titles, URLs, and domains in the selected filter, including rows in collapsed groups. Every space-separated term must occur in the metadata, ignoring case. Search never reads page-body text. Rank exact titles first, then the number of distinct terms in the title and then the domain. For equally relevant open tabs, prefer the most recently visited. Use Chrome’s lastAccessed and switches observed on this dashboard since its last snapshot. Unknown times sort last. Keep source order for equal times and for ties in Saved or Archive. Saved groups follow their best match. Highlight visible matches in place. Path previews exclude credentials, query strings and fragments.
_Avoid_: full-text search, webpage content search, history search

**Search Result Mode**:
The temporary Open Tabs view shown for a non-empty Tab Search query. It presents every matching Tab in one flat list and replaces the grouped dashboard until the query is cleared.
_Avoid_: expanded groups, filtered domain cards

**Tab Search Shortcut**:
The `⌘K` / `Ctrl+K` keyboard command focuses Tab Search and selects the existing query. It leaves other text fields and open dialogs alone.
_Avoid_: global Chrome shortcut, browser command

**Review**:
A dedicated filter between All tabs and Duplicates. Its count covers eligible extra copies and inactive tabs. All suggestions, Extra copies and Inactive tabs share a flat searchable list.
_Avoid_: automatic sleep recommendation, high-memory alert, stale domain

**Review Candidate**:
An extra copy of an exact URL or an individual tab last accessed at least seven days ago. Homepages, active, pinned, audible and navigating tabs are excluded from suggestions. Sleeping tabs can qualify.
_Avoid_: inactive group, safe-to-close tab, unimportant tab

## Product Decisions

- Tab Out is a cleanup tool, not a per-tab memory profiler. Stable Chrome extension APIs do not provide reliable per-tab memory MB values.
- Exact per-tab memory investigation should be directed to Chrome Task Manager (Chrome menu > More tools > Task manager, then sort by Memory footprint), not represented as extension data. `Shift+Esc` is not a reliable shortcut on every platform, including macOS setups.
- A pure Chrome extension cannot programmatically open Chrome's native Task Manager. Do not add a button that implies one-click launch; Chrome extension commands can only trigger extension-owned actions.
- While visible, the dashboard coalesces Chrome tab events into a shared snapshot for the tab grid, counts, duplicate review and Now playing. Pause event-driven reads while hidden and reconcile on return. Ignore stale responses and retain the last good snapshot on query failure.
- Live updates preserve the current filter, search text, selected tab ID when still present, expanded cards and scrolling. They update Review from the same snapshot, preserve Saved edits, and never write to storage or trigger cleanup.
- All tabs groups identical URLs into one row and counts every copy. Show six distinct URLs per card by default. Preserve group order and expansion across searches and filter changes in the same dashboard.
- The copy count on a grouped row toggles individual copies in place. Each copy shows its window and position. Focus, save, close and middle-click actions on these rows target the specific tab ID. Middle-click ignores the count badge and action buttons.
- Duplicates counts every tab sharing a URL. Extra copies in Review counts only eligible surplus tabs. Duplicates and Sleeping show individual tabs so that focus, save, and close always target the selected copy.
- Saved counts active saved items only. Show its searchable archive when the main search is clear.
- Hover or focus a tab title to preview the original title and URL without credentials, query strings or fragments. This also applies to Review, Saved and Archive.
- Focus header search with `⌘K` / `Ctrl+K`. Switching filters keeps the query. Pressing `Esc` in the search box clears the query and returns to the selected filter. Open tab results use a flat list. Saved results stay grouped by domain.
- With a query in the focused search box, select the first match by default. Arrow keys cycle through matches, and Enter switches to the selected tab by ID or opens its Saved link. Ignore these shortcuts during text composition.
- Review keeps the main dashboard clear. Its default list puts extra copies first, followed by single tabs with a valid Chrome lastAccessed at least seven days old, oldest first. The badge and segment counts are independent of search text. Search stays within the active segment.
- Cards, Duplicates and Review share the same rules. Exclude navigating copies from cleanup. Keep every active, pinned and audible tab. Count only eligible targets on cleanup buttons and recheck them before closing. For each repeated URL, retain an active tab first, then a protected tab, then the most recently visited copy. Break ties in browser order. Never offer the retained copy as inactive while copies exist. Extra copy compares window and tab positions and shows a sanitized URL. Close copy rechecks both IDs and the exact URL under the duplicate cleanup lock before removing only the selected tab.
- Inactive rows offer Close and Save & close. Every suggestion supports Keep for 30 days, which leaves all tabs open and snoozes the exact URL across dashboards. Undo Keep removes only the matching snooze. Each action targets one row. No automatic cleanup or multi-select.
- Save & close persists first and closes only on success. It reuses an active, non-dismissed Saved for Later record for the same URL; archived records remain unchanged. Failed saves never close a tab, and failed closes retain the saved record with a retry message. Close actions recheck tab identity and active/pinned/audible protection before execution.
- Undo covers each successful tab close, Save & close, Keep, or duplicate cleanup for 10 seconds from that action. Undo the newest first, without extending earlier deadlines. History lives only in the current dashboard. A batch counts as one action. Reopen URLs in the background in the original window and index order, preserving pinned status. A missing window falls back to the dashboard window only in the same browsing mode. Review recomputes suggestions from the reopened tabs and current visit times. Page runtime and unsaved form state cannot be recovered.
- Undo removes a new save only if it has not since been reused, archived or dismissed. Preserve pre-existing records. If restoring a batch or updating storage fails, retry only unfinished work within the original time limit.
- Review actions run one at a time to prevent duplicate submissions and keep Undo ordering predictable. Errors leave a retry path. Saved-list read/modify/write operations use an origin-wide Web Lock when available to avoid concurrent updates overwriting each other across Tab Out pages.
- The primary cleanup action is sleeping tabs with `chrome.tabs.discard()`, not bulk closing tabs.
- Bulk "Close all" actions should not be the main cleanup path.
- Show global and group sleep actions only in All tabs with no search query. Limit each action to the original eligible tabs still at the same URL and still eligible at execution time. Exclude active, already discarded, navigating, non-auto-discardable, audible, and pinned tabs.
- Sleep actions should use optimistic UI updates: immediately mark eligible tabs as Sleeping/Freed Feedback in Tab Out, then call `chrome.tabs.discard()` in the background. On rejection or an unconfirmed discard, clear the pending state and row accent for that attempt, refresh the snapshot and allow manual retries. Report only confirmed successes.
- Keep optimistic Sleeping state separate from Freed Feedback. Optimistic Sleeping prevents later tab fetches from reverting the current Tab Out page to Live; Freed Feedback is only the short-lived row accent.
- Silently refresh system memory when Tab Out becomes visible and after the last discard in a Sleep batch. Keep manual refresh available. Do not poll.
- Compare fresh system snapshots before and after Sleep. Show the signed change in available memory briefly with the confirmed tab count. Omit the change if either reading is missing or invalid. Other applications also affect this device-wide change.

## Tab State Color Model

Resource states should be rendered as:

- **Live**: active and background tabs share one resource state color.
- **Frozen**: paused by Chrome but still loaded in memory.
- **Sleeping**: discarded by Chrome and will reload when selected.
- **Freed Feedback**: same sleeping resource state, plus a short-lived accent/highlight showing Tab Out just performed the action.

Freed Feedback should not use a separate status-bar color from Sleeping. Use the Sleeping status bar plus a temporary row-level accent.
