/* ================================================================
   Tab Out — Dashboard App (Pure Extension Edition)

   This file is the brain of the dashboard. Now that the dashboard
   IS the extension page (not inside an iframe), it can call
   chrome.tabs and chrome.storage directly — no postMessage bridge needed.

   What this file does:
   1. Reads open browser tabs directly via chrome.tabs.query()
   2. Groups tabs by domain with a landing pages category
   3. Renders domain cards, banners, and stats
   4. Handles all user actions (close tabs, save for later, focus tab)
   5. Stores "Saved for Later" tabs in chrome.storage.local (no server)
   ================================================================ */

'use strict';


/* ----------------------------------------------------------------
   CHROME TABS — Direct API Access

   Since this page IS the extension's new tab page, it has full
   access to chrome.tabs and chrome.storage. No middleman needed.
   ---------------------------------------------------------------- */

// All open tabs — populated by fetchOpenTabs()
let openTabs = [];
const FREED_FEEDBACK_MS = 6000;
const REVIEW_INACTIVE_MS = 7 * 24 * 60 * 60 * 1000;
const REVIEW_SNOOZE_MS = 30 * 24 * 60 * 60 * 1000;
const optimisticSleepingTabIds = new Set();
const freedFeedbackUntilByTabId = new Map();
let freedFeedbackTimer = null;
let reviewSnoozesByUrl = {};
let isNeedsReviewExpanded = false;
// Membership and order are fixed for this page, including completed groups.
let reviewSessionGroups = null;
let reviewSessionWindowIds = [];
let expandedReviewDomain = null;
let reviewBusy = false;
let reviewUndo = null;
let reviewUndoTimer = null;
const REVIEW_UNDO_MS = 10_000;

function hasFreedFeedback(tabId, now = Date.now()) {
  const feedbackUntil = freedFeedbackUntilByTabId.get(tabId);
  return typeof feedbackUntil === 'number' && feedbackUntil > now;
}

function pruneExpiredFreedFeedback(now = Date.now()) {
  for (const [tabId, feedbackUntil] of freedFeedbackUntilByTabId) {
    if (feedbackUntil <= now) freedFeedbackUntilByTabId.delete(tabId);
  }
}

function syncOpenTabFeedbackFlags(now = Date.now()) {
  openTabs = openTabs.map(tab => {
    const freedByTabOut = Boolean(tab.discarded && hasFreedFeedback(tab.id, now));
    return tab.freedByTabOut === freedByTabOut ? tab : { ...tab, freedByTabOut };
  });
}

function scheduleFreedFeedbackCleanup() {
  if (freedFeedbackTimer) {
    clearTimeout(freedFeedbackTimer);
    freedFeedbackTimer = null;
  }

  const now = Date.now();
  pruneExpiredFreedFeedback(now);

  let nextFeedbackUntil = Infinity;
  for (const feedbackUntil of freedFeedbackUntilByTabId.values()) {
    if (feedbackUntil > now) nextFeedbackUntil = Math.min(nextFeedbackUntil, feedbackUntil);
  }

  if (!Number.isFinite(nextFeedbackUntil)) return;

  freedFeedbackTimer = setTimeout(() => {
    freedFeedbackTimer = null;
    pruneExpiredFreedFeedback();
    syncOpenTabFeedbackFlags();
    updateVisibleTabStates();
    scheduleFreedFeedbackCleanup();
  }, Math.max(nextFeedbackUntil - now, 0) + 25);
}

function reconcileSleepTracking(chromeTabs, now = Date.now()) {
  const tabIds = new Set(chromeTabs.map(tab => tab.id).filter(id => id != null));

  for (const tabId of optimisticSleepingTabIds) {
    if (!tabIds.has(tabId)) optimisticSleepingTabIds.delete(tabId);
  }

  for (const tabId of freedFeedbackUntilByTabId.keys()) {
    if (!tabIds.has(tabId)) freedFeedbackUntilByTabId.delete(tabId);
  }

  pruneExpiredFreedFeedback(now);

  for (const tab of chromeTabs) {
    if (tab.id == null) continue;

    if (tab.discarded) {
      optimisticSleepingTabIds.delete(tab.id);
      continue;
    }

    if (tab.active) {
      optimisticSleepingTabIds.delete(tab.id);
      freedFeedbackUntilByTabId.delete(tab.id);
    }
  }
}

function hasSystemMemoryApi() {
  return (
    typeof chrome !== 'undefined' &&
    chrome.system &&
    chrome.system.memory &&
    typeof chrome.system.memory.getInfo === 'function'
  );
}

async function getSystemMemoryInfo() {
  if (!hasSystemMemoryApi()) return null;

  return new Promise(resolve => {
    let settled = false;
    const finish = info => {
      if (settled) return;
      settled = true;
      resolve(info || null);
    };

    setTimeout(() => finish(null), 1500);

    try {
      const maybePromise = chrome.system.memory.getInfo(finish);
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(finish).catch(() => finish(null));
      }
    } catch {
      try {
        const maybePromise = chrome.system.memory.getInfo();
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(finish).catch(() => finish(null));
          return;
        }
      } catch {}
      finish(null);
    }
  });
}

function normalizeSystemMemoryInfo(info) {
  if (!info) return null;

  const capacity = Number(info.capacity);
  const availableCapacity = Number(info.availableCapacity);
  if (!Number.isFinite(capacity) || !Number.isFinite(availableCapacity) || capacity <= 0) {
    return null;
  }

  const usedCapacity = Math.max(capacity - availableCapacity, 0);
  return {
    capacity,
    availableCapacity,
    usedCapacity,
    usedPercent: Math.min((usedCapacity / capacity) * 100, 100),
  };
}

/**
 * fetchOpenTabs()
 *
 * Reads all currently open browser tabs directly from Chrome.
 * Sets the extensionId flag so we can identify Tab Out's own pages.
 */
async function fetchOpenTabs() {
  try {
    const extensionId = chrome.runtime.id;
    // The new URL for this page is now index.html (not newtab.html)
    const newtabUrl = `chrome-extension://${extensionId}/index.html`;

    const tabs = await chrome.tabs.query({});
    const now = Date.now();
    reconcileSleepTracking(tabs, now);
    openTabs = tabs.map(t => {
      const discarded = Boolean(t.discarded || optimisticSleepingTabIds.has(t.id));
      return {
        id:       t.id,
        url:      t.url,
        title:    t.title,
        windowId: t.windowId,
        index:    t.index,
        active:   t.active,
        audible:  t.audible,
        pinned:   t.pinned,
        lastAccessed: t.lastAccessed,
        discarded,
        frozen:    t.frozen,
        autoDiscardable: t.autoDiscardable,
        freedByTabOut: Boolean(discarded && hasFreedFeedback(t.id, now)),
        // Flag Tab Out's own pages so we can detect duplicate new tabs
        isTabOut: t.url === newtabUrl || t.url === 'chrome://newtab/',
      };
    });
    scheduleFreedFeedbackCleanup();
  } catch {
    // chrome.tabs API unavailable (shouldn't happen in an extension page)
    openTabs = [];
    optimisticSleepingTabIds.clear();
    freedFeedbackUntilByTabId.clear();
    scheduleFreedFeedbackCleanup();
  }
}

function renderPlayingTabs(tabs) {
  const list = document.getElementById('playingTabList');
  const existing = new Map(Array.from(list.children, button => [Number(button.dataset.tabId), button]));
  const windowIds = [...new Set(tabs.map(tab => tab.windowId))];
  const titles = tabs.map(tab => tab.title || tab.url || 'Untitled tab');
  const titleCounts = new Map();
  for (const title of titles) titleCounts.set(title, (titleCounts.get(title) || 0) + 1);

  tabs.forEach((tab, index) => {
    let button = existing.get(tab.id);
    if (!button) {
      button = document.createElement('button');
      button.type = 'button';
      button.dataset.action = 'focus-playing-tab';
      button.dataset.tabId = tab.id;
      list.append(button);
    }
    existing.delete(tab.id);
    const title = titles[index];
    const label = titleCounts.get(title) > 1
      ? `${title} · Window ${windowIds.indexOf(tab.windowId) + 1} · Tab ${tab.index + 1}`
      : title;
    if (button.textContent !== label) {
      button.textContent = label;
      button.title = label;
    }
  });
  for (const button of existing.values()) button.remove();
  document.getElementById('playingTabs').hidden = tabs.length === 0;
}

function watchPlayingTabs() {
  const api = globalThis.chrome?.tabs;
  if (!api) return;

  let revision = 0;
  let pending = false;
  async function refresh() {
    revision++;
    if (pending || document.hidden) return;
    pending = true;
    try {
      // Coalesce events that arrive during a query and discard the stale snapshot.
      while (!document.hidden) {
        const requested = revision;
        const tabs = await api.query({ audible: true, muted: false }).catch(() => []);
        if (requested !== revision) continue;
        renderPlayingTabs(tabs);
        break;
      }
    } finally {
      pending = false;
    }
  }

  api.onUpdated.addListener((_id, change, tab) => {
    if ('audible' in change || 'mutedInfo' in change || (tab.audible && ('title' in change || 'url' in change))) refresh();
  });
  // Positions disambiguate matching titles, including after a tab moves between windows.
  for (const event of [api.onCreated, api.onRemoved, api.onReplaced, api.onMoved, api.onAttached]) {
    event.addListener(refresh);
  }
  document.addEventListener('visibilitychange', refresh);
  refresh();
}

async function focusTabById(tabId) {
  const tab = await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
}

/**
 * focusTab(url)
 *
 * Switches Chrome to the tab with the given URL (exact match first,
 * then hostname fallback). Also brings the window to the front.
 */
async function focusTab(url) {
  if (!url) return;
  const allTabs = await chrome.tabs.query({});
  const currentWindow = await chrome.windows.getCurrent();

  // Try exact URL match first
  let matches = allTabs.filter(t => t.url === url);

  // Fall back to hostname match
  if (matches.length === 0) {
    try {
      const targetHost = new URL(url).hostname;
      matches = allTabs.filter(t => {
        try { return new URL(t.url).hostname === targetHost; }
        catch { return false; }
      });
    } catch {}
  }

  if (matches.length === 0) return;

  // Prefer a match in a different window so it actually switches windows
  const match = matches.find(t => t.windowId !== currentWindow.id) || matches[0];
  await focusTabById(match.id);
}

/**
 * closeDuplicateTabs(urls, keepOne)
 *
 * Closes duplicate tabs for the given list of URLs.
 * keepOne=true → keep one copy of each, close the rest.
 * keepOne=false → close all copies.
 */
async function closeDuplicateTabs(urls, keepOne = true) {
  const allTabs = await chrome.tabs.query({});
  const toClose = [];

  for (const url of urls) {
    const matching = allTabs.filter(t => t.url === url);
    if (keepOne) {
      const keep = matching.find(t => t.active) || matching[0];
      for (const tab of matching) {
        if (tab.id !== keep.id) toClose.push(tab.id);
      }
    } else {
      for (const tab of matching) toClose.push(tab.id);
    }
  }

  if (toClose.length > 0) await chrome.tabs.remove(toClose);
  await fetchOpenTabs();
}

function getDuplicateTabInfo(tabs) {
  const urlCounts = new Map();
  for (const tab of tabs || []) {
    if (!tab.url) continue;
    urlCounts.set(tab.url, (urlCounts.get(tab.url) || 0) + 1);
  }

  const dupeUrls = [];
  let duplicateCount = 0;
  for (const [url, count] of urlCounts) {
    if (count <= 1) continue;
    dupeUrls.push(url);
    duplicateCount += count - 1;
  }

  return { dupeUrls, duplicateCount };
}

const duplicateReviewKeepTabIds = new Map();

function getDuplicateTabGroups(tabs) {
  const tabsByUrl = new Map();
  for (const tab of tabs || []) {
    if (!tab.url) continue;
    const matching = tabsByUrl.get(tab.url) || [];
    matching.push(tab);
    tabsByUrl.set(tab.url, matching);
  }

  return [...tabsByUrl.entries()]
    .filter(([, matching]) => matching.length > 1)
    .map(([url, matching]) => ({ url, tabs: matching }));
}

function closeDuplicateReview() {
  const modal = document.getElementById('duplicateReviewModal');
  const body = document.getElementById('duplicateReviewBody');
  if (modal) modal.hidden = true;
  if (body) body.textContent = '';
  document.documentElement.classList.remove('duplicate-review-open');
  duplicateReviewKeepTabIds.clear();
}

function renderDuplicateReview() {
  const modal = document.getElementById('duplicateReviewModal');
  const body = document.getElementById('duplicateReviewBody');
  if (!modal || !body) return;

  const groups = getDuplicateTabGroups(getRealTabs());
  if (groups.length === 0) {
    closeDuplicateReview();
    return;
  }

  const duplicateCount = groups.reduce((total, group) => total + group.tabs.length - 1, 0);
  body.innerHTML = `
    <p class="duplicate-review-summary"><strong>${duplicateCount} extra tab${duplicateCount !== 1 ? 's' : ''} to review</strong><span>Choose one tab to keep in each group, then close the extras yourself.</span></p>
    <div class="duplicate-review-groups">
      ${groups.map(group => {
        const previousKeepId = duplicateReviewKeepTabIds.get(group.url);
        const keepTab = group.tabs.find(tab => String(tab.id) === previousKeepId)
          || group.tabs.find(tab => tab.active)
          || group.tabs[0];
        duplicateReviewKeepTabIds.set(group.url, String(keepTab.id));

        const title = cleanTitle(smartTitle(group.tabs[0].title, group.url));
        return `
          <section class="duplicate-review-group">
            <div class="duplicate-review-group-header">
              <strong>${escapeHtml(title)}</strong>
              <span>${group.tabs.length} copies</span>
            </div>
            <div class="duplicate-review-url">${escapeHtml(group.url)}</div>
            <div class="duplicate-review-tabs">
              ${group.tabs.map(tab => {
                const isKeep = String(tab.id) === String(keepTab.id);
                const tabTitle = cleanTitle(smartTitle(tab.title, tab.url));
                const safeTabId = escapeHtml(tab.id);
                const safeUrl = escapeHtml(encodeURIComponent(group.url));
                return `
                  <div class="duplicate-review-tab ${isKeep ? 'is-keep' : ''}">
                    <div class="duplicate-review-tab-copy">
                      <strong>${escapeHtml(tabTitle)}</strong>
                      <span>${tab.active ? 'Active tab' : `Window ${escapeHtml(tab.windowId)}`}</span>
                    </div>
                    <div class="duplicate-review-tab-actions">
                      <button class="action-btn ${isKeep ? 'primary' : ''}" data-action="keep-duplicate-tab" data-tab-id="${safeTabId}" data-duplicate-url="${safeUrl}" aria-pressed="${isKeep}" aria-label="Keep tab: ${escapeHtml(tabTitle)}">${isKeep ? 'Keeping' : 'Keep this'}</button>
                      ${isKeep ? '' : `<button class="action-btn danger" data-action="close-duplicate-tab" data-tab-id="${safeTabId}" data-duplicate-url="${safeUrl}" aria-label="Close duplicate tab: ${escapeHtml(tabTitle)}">Close</button>`}
                    </div>
                  </div>`;
              }).join('')}
            </div>
          </section>`;
      }).join('')}
    </div>`;
  document.documentElement.classList.add('duplicate-review-open');
  modal.hidden = false;
}

async function openDuplicateReview() {
  await fetchOpenTabs();
  if (getDuplicateTabGroups(getRealTabs()).length === 0) {
    renderOpenTabsSectionCount();
    showToast('No duplicates found');
    return;
  }
  renderDuplicateReview();
}

function canFreeMemoryFromTab(tab) {
  return Boolean(
    tab &&
    tab.id != null &&
    !tab.active &&
    !tab.discarded &&
    tab.autoDiscardable !== false &&
    !tab.audible &&
    !tab.pinned
  );
}

function getFreeMemoryCandidates(tabs) {
  return (tabs || []).filter(canFreeMemoryFromTab);
}

function pruneReviewSnoozes(snoozes, now = Date.now()) {
  return Object.fromEntries(Object.entries(snoozes || {}).filter(([, until]) => until > now));
}

async function loadReviewSnoozes() {
  try {
    const { reviewSnoozesByUrl: storedSnoozes = {} } = await chrome.storage.local.get('reviewSnoozesByUrl');
    reviewSnoozesByUrl = pruneReviewSnoozes(storedSnoozes);
  } catch {
    reviewSnoozesByUrl = {};
  }
}

async function snoozeReviewUrls(urls, now = Date.now()) {
  const { reviewSnoozesByUrl: storedSnoozes = {} } = await chrome.storage.local.get('reviewSnoozesByUrl');
  const snoozes = pruneReviewSnoozes(storedSnoozes, now);
  const until = now + REVIEW_SNOOZE_MS;

  for (const url of urls) snoozes[url] = until;

  await chrome.storage.local.set({ reviewSnoozesByUrl: snoozes });
  reviewSnoozesByUrl = snoozes;
}

function isReviewCandidate(tab, now = Date.now()) {
  const snoozedUntil = reviewSnoozesByUrl[tab?.url];

  return Boolean(
    tab &&
    tab.id != null &&
    !tab.active &&
    !tab.pinned &&
    !tab.audible &&
    Number.isFinite(tab.lastAccessed) &&
    tab.lastAccessed > 0 &&
    now - tab.lastAccessed >= REVIEW_INACTIVE_MS &&
    (!snoozedUntil || snoozedUntil <= now)
  );
}

function getNeedsReviewGroups(groups = domainGroups, now = Date.now()) {
  return groups
    .filter(group => group.domain !== '__landing-pages__')
    .map(group => {
      const candidates = (group.tabs || []).filter(tab => isReviewCandidate(tab, now));
      const oldestLastAccessed = Math.min(...candidates.map(tab => tab.lastAccessed));
      return { group, candidates, oldestLastAccessed };
    })
    .filter(({ candidates }) => candidates.length > 0)
    .sort((a, b) => (
      a.oldestLastAccessed - b.oldestLastAccessed ||
      b.candidates.length - a.candidates.length
    ));
}

function formatInactiveDuration(lastAccessed, now = Date.now()) {
  const inactiveMinutes = Math.floor(Math.max(now - lastAccessed, 0) / (60 * 1000));
  if (inactiveMinutes < 60) return `${Math.max(inactiveMinutes, 1)} min`;

  const inactiveHours = Math.floor(inactiveMinutes / 60);
  if (inactiveHours < 24) return `${inactiveHours} hour${inactiveHours === 1 ? '' : 's'}`;

  const inactiveDays = Math.floor(inactiveHours / 24);
  return `${inactiveDays} day${inactiveDays === 1 ? '' : 's'}`;
}

function getReviewSessionGroups() {
  if (reviewSessionGroups === null) {
    reviewSessionWindowIds = [...new Set(openTabs.map(tab => tab.windowId))];
    reviewSessionGroups = getNeedsReviewGroups().slice(0, 6).map(({ group, candidates }) => ({
      domain: group.domain,
      label: group.label || friendlyDomain(group.domain),
      candidates: candidates.map(tab => ({ ...tab, handled: false, error: '' })),
    }));
  }
  return reviewSessionGroups;
}

function getRemainingReviewTabs(group) {
  return group.candidates.filter(tab => !tab.handled && !(reviewSnoozesByUrl[tab.url] > Date.now()));
}

function findReviewTab(tabId) {
  return getReviewSessionGroups().flatMap(group => group.candidates)
    .find(tab => tab.id === tabId && !tab.handled);
}

async function getReviewActionTarget(candidate) {
  const tabs = await chrome.tabs.query({});
  const current = tabs.find(tab => tab.id === candidate.id);
  if (!current) {
    candidate.handled = true;
    showToast('This tab is already closed');
    return null;
  }
  if (current.url !== candidate.url) throw new Error('This tab has navigated elsewhere. Refresh Tab Out before reviewing it.');
  if (current.active || current.pinned || current.audible) {
    throw new Error('This tab is now active, pinned, or playing audio. Try again after its state changes.');
  }
  return current;
}

async function handleReviewAction(action, tabId) {
  const candidate = findReviewTab(tabId);
  if (!candidate || reviewBusy) return;
  const shouldRestoreFocus = document.getElementById('needsReviewMount')?.contains(document.activeElement);
  reviewBusy = true;
  candidate.error = '';
  renderNeedsReviewMount();
  renderReviewUndo();
  let saved = false;
  try {
    if (action === 'review-keep') {
      await snoozeReviewUrls([candidate.url]);
      // Same-URL copies leave every group in this page's snapshot together.
      for (const group of getReviewSessionGroups()) {
        for (const tab of group.candidates) {
          if (tab.url === candidate.url) tab.handled = true;
        }
      }
      showToast('Kept open · same URL hidden from review for 30 days');
    } else {
      let target = await getReviewActionTarget(candidate);
      if (target) {
        if (action === 'review-save') {
          const result = await saveTabForLater(target);
          saved = true;
          if (result.created) candidate.createdSavedId = result.item.id;
          // Saving is asynchronous: never close a page that changed meanwhile.
          target = await getReviewActionTarget(candidate);
        }
        if (target) {
          await chrome.tabs.remove(target.id);
          candidate.handled = true;
          setReviewUndo({
            tab: target,
            candidate,
            createdSavedId: action === 'review-save' ? candidate.createdSavedId : null,
            message: action === 'review-save' ? 'Saved & closed' : 'Tab closed',
          });
        }
      }
    }
    await renderStaticDashboard();
  } catch (error) {
    candidate.error = `${saved ? 'Saved, but not closed. ' : ''}${error.message || 'Could not complete this action.'} You can retry.`;
    if (saved) await renderDeferredColumn();
  } finally {
    reviewBusy = false;
    renderNeedsReviewMount();
    renderReviewUndo();
    if (shouldRestoreFocus) focusReviewAfterAction(candidate);
  }
}

function focusReviewAfterAction(candidate) {
  const mount = document.getElementById('needsReviewMount');
  if (!mount) return;
  // Return keyboard focus to a non-destructive target, never the next Close.
  const title = mount.querySelector(`[data-action="review-focus"][data-review-tab-id="${candidate.id}"]`);
  const groupButton = [...mount.querySelectorAll('[data-action="review-tabs"]')]
    .find(button => decodeURIComponent(button.dataset.reviewDomain) === expandedReviewDomain);
  (title || groupButton || mount.querySelector('.needs-review-toggle'))?.focus({ preventScroll: true });
}

function setReviewUndo(operation) {
  clearTimeout(reviewUndoTimer);
  reviewUndo = { ...operation, expiresAt: Date.now() + REVIEW_UNDO_MS, restoredTab: null };
  reviewUndoTimer = setTimeout(() => {
    if (!reviewBusy) reviewUndo = null;
    renderReviewUndo();
  }, REVIEW_UNDO_MS);
  renderReviewUndo();
}

function renderReviewUndo() {
  const toast = document.getElementById('reviewUndoToast');
  if (!toast) return;
  if (reviewUndo && !reviewBusy && Date.now() >= reviewUndo.expiresAt) reviewUndo = null;
  toast.hidden = !reviewUndo;
  toast.classList.toggle('visible', Boolean(reviewUndo));
  if (!reviewUndo) return;
  document.getElementById('reviewUndoText').textContent = reviewUndo.message;
  document.getElementById('reviewUndoButton').disabled = reviewBusy;
}

async function undoReviewAction() {
  const operation = reviewUndo;
  if (!operation || reviewBusy || Date.now() >= operation.expiresAt) return;
  reviewBusy = true;
  renderNeedsReviewMount();
  renderReviewUndo();
  try {
    if (!operation.restoredTab) {
      let originalWindowExists = true;
      try {
        await chrome.windows.get(operation.tab.windowId);
      } catch {
        originalWindowExists = false;
      }
      const destination = originalWindowExists
        ? { windowId: operation.tab.windowId, ...(Number.isInteger(operation.tab.index) ? { index: operation.tab.index } : {}) }
        : { windowId: (await chrome.windows.getCurrent()).id };
      operation.restoredTab = await chrome.tabs.create({ url: operation.tab.url, active: false, ...destination });
      Object.assign(operation.candidate, {
        id: operation.restoredTab.id,
        windowId: operation.restoredTab.windowId,
        index: operation.restoredTab.index,
        lastAccessed: operation.restoredTab.lastAccessed || Date.now(),
        handled: false,
        error: '',
      });
    }
    if (operation.createdSavedId) {
      await updateSavedTabs(deferred => {
        const index = deferred.findIndex(item => item.id === operation.createdSavedId);
        if (index !== -1) deferred.splice(index, 1);
      });
      operation.candidate.createdSavedId = null;
    }
    reviewUndo = null;
    clearTimeout(reviewUndoTimer);
    showToast('Tab reopened');
    await renderStaticDashboard();
  } catch (error) {
    // A retry after a storage failure only removes our saved record; it never opens another copy.
    operation.message = operation.restoredTab
      ? 'Tab reopened; saved copy could not be removed. Retry Undo.'
      : 'Could not reopen tab. Retry Undo.';
    console.warn('[tab-out] Undo failed:', error);
    if (operation.restoredTab) await renderStaticDashboard();
    if (Date.now() >= operation.expiresAt) showToast(operation.restoredTab ? 'Tab reopened; saved copy kept' : 'Could not reopen tab');
  } finally {
    reviewBusy = false;
    renderNeedsReviewMount();
    renderReviewUndo();
    focusReviewAfterAction(operation.candidate);
  }
}

function markTabsAsSleeping(tabIds) {
  const now = Date.now();
  openTabs = openTabs.map(tab => {
    if (!tabIds.has(tab.id)) return tab;
    return {
      ...tab,
      discarded: true,
      freedByTabOut: hasFreedFeedback(tab.id, now),
    };
  });
}

async function discardTabsInBackground(tabIds) {
  for (const tabId of tabIds) {
    try {
      await chrome.tabs.discard(tabId);
    } catch (err) {
      console.warn('[tab-out] Could not discard tab:', tabId, err);
    }
  }
}

function sleepTabsOptimistically(tabs) {
  const candidates = getFreeMemoryCandidates(tabs);
  const candidateIds = new Set(candidates.map(tab => tab.id));
  const feedbackUntil = Date.now() + FREED_FEEDBACK_MS;

  for (const tabId of candidateIds) {
    optimisticSleepingTabIds.add(tabId);
    freedFeedbackUntilByTabId.set(tabId, feedbackUntil);
  }

  markTabsAsSleeping(candidateIds);
  scheduleFreedFeedbackCleanup();
  void discardTabsInBackground(candidateIds);

  return {
    candidates: candidates.length,
    slept: candidates.length,
  };
}

/**
 * closeTabOutDupes()
 *
 * Closes all duplicate Tab Out new-tab pages except the current one.
 */
async function closeTabOutDupes() {
  const extensionId = chrome.runtime.id;
  const newtabUrl = `chrome-extension://${extensionId}/index.html`;

  const allTabs = await chrome.tabs.query({});
  const currentWindow = await chrome.windows.getCurrent();
  const tabOutTabs = allTabs.filter(t =>
    t.url === newtabUrl || t.url === 'chrome://newtab/'
  );

  if (tabOutTabs.length <= 1) return;

  // Keep the active Tab Out tab in the CURRENT window — that's the one the
  // user is looking at right now. Falls back to any active one, then the first.
  const keep =
    tabOutTabs.find(t => t.active && t.windowId === currentWindow.id) ||
    tabOutTabs.find(t => t.active) ||
    tabOutTabs[0];
  const toClose = tabOutTabs.filter(t => t.id !== keep.id).map(t => t.id);
  if (toClose.length > 0) await chrome.tabs.remove(toClose);
  await fetchOpenTabs();
}


/* ----------------------------------------------------------------
   SAVED FOR LATER — chrome.storage.local

   Replaces the old server-side SQLite + REST API with Chrome's
   built-in key-value storage. Data persists across browser sessions
   and doesn't require a running server.

   Data shape stored under the "deferred" key:
   [
     {
       id: "1712345678901",          // timestamp-based unique ID
       url: "https://example.com",
       title: "Example Page",
       savedAt: "2026-04-04T10:00:00.000Z",  // ISO date string
       completed: false,             // true = checked off (archived)
       dismissed: false              // true = dismissed without reading
     },
     ...
   ]
   ---------------------------------------------------------------- */

/**
 * saveTabForLater(tab)
 *
 * Saves a single tab to the "Saved for Later" list in chrome.storage.local.
 * @param {{ url: string, title: string }} tab
 */
let savedTabsWriteQueue = Promise.resolve();

function updateSavedTabs(update) {
  const write = async () => {
    const { deferred = [] } = await chrome.storage.local.get('deferred');
    const result = update(deferred);
    await chrome.storage.local.set({ deferred });
    return result;
  };
  // Web Locks serialize read/modify/write across multiple Tab Out pages.
  const operation = savedTabsWriteQueue.then(() => navigator.locks
    ? navigator.locks.request('tab-out-saved-tabs', write)
    : write());
  savedTabsWriteQueue = operation.catch(() => {});
  return operation;
}

async function saveTabForLater(tab) {
  return updateSavedTabs(deferred => {
    const existing = deferred.find(item => item.url === tab.url && !item.completed && !item.dismissed);
    if (existing) return { item: existing, created: false };
    const item = {
      id:        crypto.randomUUID(),
      url:       tab.url,
      title:     tab.title,
      savedAt:   new Date().toISOString(),
      completed: false,
      dismissed: false,
    };
    deferred.push(item);
    return { item, created: true };
  });
}

/**
 * getSavedTabs()
 *
 * Returns all saved tabs from chrome.storage.local.
 * Filters out dismissed items (those are gone for good).
 * Splits into active (not completed) and archived (completed).
 */
async function getSavedTabs() {
  const { deferred = [] } = await chrome.storage.local.get('deferred');
  const visible = deferred.filter(t => !t.dismissed);
  return {
    active:   visible.filter(t => !t.completed),
    archived: visible.filter(t => t.completed),
  };
}

/**
 * checkOffSavedTab(id)
 *
 * Marks a saved tab as completed (checked off). It moves to the archive.
 */
async function checkOffSavedTab(id) {
  await updateSavedTabs(deferred => {
    const tab = deferred.find(t => t.id === id);
    if (tab) {
      tab.completed = true;
      tab.completedAt = new Date().toISOString();
    }
  });
}

/**
 * dismissSavedTab(id)
 *
 * Marks a saved tab as dismissed (removed from all lists).
 */
async function dismissSavedTab(id) {
  await updateSavedTabs(deferred => {
    const tab = deferred.find(t => t.id === id);
    if (tab) tab.dismissed = true;
  });
}


/* ----------------------------------------------------------------
   UI HELPERS
   ---------------------------------------------------------------- */

/**
 * playCloseSound()
 *
 * Plays a clean "swoosh" sound when tabs are closed.
 * Built entirely with the Web Audio API — no sound files needed.
 * A filtered noise sweep that descends in pitch, like air moving.
 */
function playCloseSound() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const t = ctx.currentTime;

    // Swoosh: shaped white noise through a sweeping bandpass filter
    const duration = 0.25;
    const buffer = ctx.createBuffer(1, ctx.sampleRate * duration, ctx.sampleRate);
    const data = buffer.getChannelData(0);

    // Generate noise with a natural envelope (quick attack, smooth decay)
    for (let i = 0; i < data.length; i++) {
      const pos = i / data.length;
      // Envelope: ramps up fast in first 10%, then fades out smoothly
      const env = pos < 0.1 ? pos / 0.1 : Math.pow(1 - (pos - 0.1) / 0.9, 1.5);
      data[i] = (Math.random() * 2 - 1) * env;
    }

    const source = ctx.createBufferSource();
    source.buffer = buffer;

    // Bandpass filter sweeps from high to low — creates the "swoosh" character
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.Q.value = 2.0;
    filter.frequency.setValueAtTime(4000, t);
    filter.frequency.exponentialRampToValueAtTime(400, t + duration);

    // Volume
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.15, t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + duration);

    source.connect(filter).connect(gain).connect(ctx.destination);
    source.start(t);

    setTimeout(() => ctx.close(), 500);
  } catch {
    // Audio not supported — fail silently
  }
}

/**
 * shootConfetti(x, y)
 *
 * Shoots a burst of colorful confetti particles from the given screen
 * coordinates (typically the center of a card being closed).
 * Pure CSS + JS, no libraries.
 */
function shootConfetti(x, y) {
  const colors = [
    '#c8713a', // amber
    '#e8a070', // amber light
    '#5a7a62', // sage
    '#8aaa92', // sage light
    '#5a6b7a', // slate
    '#8a9baa', // slate light
    '#d4b896', // warm paper
    '#b35a5a', // rose
  ];

  const particleCount = 17;

  for (let i = 0; i < particleCount; i++) {
    const el = document.createElement('div');

    const isCircle = Math.random() > 0.5;
    const size = 5 + Math.random() * 6; // 5–11px
    const color = colors[Math.floor(Math.random() * colors.length)];

    el.style.cssText = `
      position: fixed;
      left: ${x}px;
      top: ${y}px;
      width: ${size}px;
      height: ${size}px;
      background: ${color};
      border-radius: ${isCircle ? '50%' : '2px'};
      pointer-events: none;
      z-index: 9999;
      transform: translate(-50%, -50%);
      opacity: 1;
    `;
    document.body.appendChild(el);

    // Physics: random angle and speed for the outward burst
    const angle   = Math.random() * Math.PI * 2;
    const speed   = 60 + Math.random() * 120;
    const vx      = Math.cos(angle) * speed;
    const vy      = Math.sin(angle) * speed - 80; // bias upward
    const gravity = 200;

    const startTime = performance.now();
    const duration  = 700 + Math.random() * 200; // 700–900ms

    function frame(now) {
      const elapsed  = (now - startTime) / 1000;
      const progress = elapsed / (duration / 1000);

      if (progress >= 1) { el.remove(); return; }

      const px = vx * elapsed;
      const py = vy * elapsed + 0.5 * gravity * elapsed * elapsed;
      const opacity = progress < 0.5 ? 1 : 1 - (progress - 0.5) * 2;
      const rotate  = elapsed * 200 * (isCircle ? 0 : 1);

      el.style.transform = `translate(calc(-50% + ${px}px), calc(-50% + ${py}px)) rotate(${rotate}deg)`;
      el.style.opacity = opacity;

      requestAnimationFrame(frame);
    }

    requestAnimationFrame(frame);
  }
}

/**
 * animateCardOut(card)
 *
 * Smoothly removes a mission card: fade + scale down, then confetti.
 * After the animation, checks if the grid is now empty.
 */
function animateCardOut(card) {
  if (!card) return;

  const rect = card.getBoundingClientRect();
  shootConfetti(rect.left + rect.width / 2, rect.top + rect.height / 2);

  card.classList.add('closing');
  setTimeout(() => {
    card.remove();
    checkAndShowEmptyState();
  }, 300);
}

/**
 * showToast(message)
 *
 * Brief pop-up notification at the bottom of the screen.
 */
function showToast(message) {
  const toast = document.getElementById('toast');
  document.getElementById('toastText').textContent = message;
  toast.classList.add('visible');
  setTimeout(() => toast.classList.remove('visible'), 2500);
}

/**
 * checkAndShowEmptyState()
 *
 * Shows a cheerful "Inbox zero" message when all domain cards are gone.
 */
function checkAndShowEmptyState() {
  const missionsEl = document.getElementById('openTabsMissions');
  if (!missionsEl) return;

  const remaining = missionsEl.querySelectorAll('.mission-card:not(.closing)').length;
  if (remaining > 0) return;

  missionsEl.innerHTML = `
    <div class="missions-empty-state">
      <div class="empty-checkmark">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor">
          <path stroke-linecap="round" stroke-linejoin="round" d="m4.5 12.75 6 6 9-13.5" />
        </svg>
      </div>
      <div class="empty-title">Inbox zero, but for tabs.</div>
      <div class="empty-subtitle">You're free.</div>
    </div>
  `;

  const countEl = document.getElementById('openTabsSectionCount');
  if (countEl) countEl.textContent = '0 domains';
}

/**
 * timeAgo(dateStr)
 *
 * Converts an ISO date string into a human-friendly relative time.
 * "2026-04-04T10:00:00Z" → "2 hrs ago" or "yesterday"
 */
function timeAgo(dateStr) {
  if (!dateStr) return '';
  const then = new Date(dateStr);
  const now  = new Date();
  const diffMins  = Math.floor((now - then) / 60000);
  const diffHours = Math.floor((now - then) / 3600000);
  const diffDays  = Math.floor((now - then) / 86400000);

  if (diffMins < 1)   return 'just now';
  if (diffMins < 60)  return diffMins + ' min ago';
  if (diffHours < 24) return diffHours + ' hr' + (diffHours !== 1 ? 's' : '') + ' ago';
  if (diffDays === 1) return 'yesterday';
  return diffDays + ' days ago';
}

/**
 * getGreeting() — "Good morning / afternoon / evening"
 */
function getGreeting() {
  const hour = new Date().getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 17) return 'Good afternoon';
  return 'Good evening';
}

/**
 * getDateDisplay() — "Friday, April 4, 2026"
 */
function getDateDisplay() {
  return new Date().toLocaleDateString('en-US', {
    weekday: 'long',
    year:    'numeric',
    month:   'long',
    day:     'numeric',
  });
}


/* ----------------------------------------------------------------
   DOMAIN & TITLE CLEANUP HELPERS
   ---------------------------------------------------------------- */

// Map of known hostnames → friendly display names.
const FRIENDLY_DOMAINS = {
  'github.com':           'GitHub',
  'www.github.com':       'GitHub',
  'gist.github.com':      'GitHub Gist',
  'youtube.com':          'YouTube',
  'www.youtube.com':      'YouTube',
  'music.youtube.com':    'YouTube Music',
  'x.com':                'X',
  'www.x.com':            'X',
  'twitter.com':          'X',
  'www.twitter.com':      'X',
  'reddit.com':           'Reddit',
  'www.reddit.com':       'Reddit',
  'old.reddit.com':       'Reddit',
  'substack.com':         'Substack',
  'www.substack.com':     'Substack',
  'medium.com':           'Medium',
  'www.medium.com':       'Medium',
  'linkedin.com':         'LinkedIn',
  'www.linkedin.com':     'LinkedIn',
  'stackoverflow.com':    'Stack Overflow',
  'www.stackoverflow.com':'Stack Overflow',
  'news.ycombinator.com': 'Hacker News',
  'google.com':           'Google',
  'www.google.com':       'Google',
  'mail.google.com':      'Gmail',
  'docs.google.com':      'Google Docs',
  'drive.google.com':     'Google Drive',
  'calendar.google.com':  'Google Calendar',
  'meet.google.com':      'Google Meet',
  'gemini.google.com':    'Gemini',
  'chatgpt.com':          'ChatGPT',
  'www.chatgpt.com':      'ChatGPT',
  'chat.openai.com':      'ChatGPT',
  'claude.ai':            'Claude',
  'www.claude.ai':        'Claude',
  'code.claude.com':      'Claude Code',
  'notion.so':            'Notion',
  'www.notion.so':        'Notion',
  'figma.com':            'Figma',
  'www.figma.com':        'Figma',
  'slack.com':            'Slack',
  'app.slack.com':        'Slack',
  'discord.com':          'Discord',
  'www.discord.com':      'Discord',
  'wikipedia.org':        'Wikipedia',
  'en.wikipedia.org':     'Wikipedia',
  'amazon.com':           'Amazon',
  'www.amazon.com':       'Amazon',
  'netflix.com':          'Netflix',
  'www.netflix.com':      'Netflix',
  'spotify.com':          'Spotify',
  'open.spotify.com':     'Spotify',
  'vercel.com':           'Vercel',
  'www.vercel.com':       'Vercel',
  'npmjs.com':            'npm',
  'www.npmjs.com':        'npm',
  'developer.mozilla.org':'MDN',
  'arxiv.org':            'arXiv',
  'www.arxiv.org':        'arXiv',
  'huggingface.co':       'Hugging Face',
  'www.huggingface.co':   'Hugging Face',
  'producthunt.com':      'Product Hunt',
  'www.producthunt.com':  'Product Hunt',
  'xiaohongshu.com':      'RedNote',
  'www.xiaohongshu.com':  'RedNote',
  'local-files':          'Local Files',
};

function friendlyDomain(hostname) {
  if (!hostname) return '';
  if (FRIENDLY_DOMAINS[hostname]) return FRIENDLY_DOMAINS[hostname];

  if (hostname.endsWith('.substack.com') && hostname !== 'substack.com') {
    return capitalize(hostname.replace('.substack.com', '')) + "'s Substack";
  }
  if (hostname.endsWith('.github.io')) {
    return capitalize(hostname.replace('.github.io', '')) + ' (GitHub Pages)';
  }

  let clean = hostname
    .replace(/^www\./, '')
    .replace(/\.(com|org|net|io|co|ai|dev|app|so|me|xyz|info|us|uk|co\.uk|co\.jp)$/, '');

  return clean.split('.').map(part => capitalize(part)).join(' ');
}

function capitalize(str) {
  if (!str) return '';
  return str.charAt(0).toUpperCase() + str.slice(1);
}

function stripTitleNoise(title) {
  if (!title) return '';
  // Strip leading notification count: "(2) Title"
  title = title.replace(/^\(\d+\+?\)\s*/, '');
  // Strip inline counts like "Inbox (16,359)"
  title = title.replace(/\s*\([\d,]+\+?\)\s*/g, ' ');
  // Strip email addresses (privacy + cleaner display)
  title = title.replace(/\s*[\-\u2010-\u2015]\s*[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g, '');
  title = title.replace(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g, '');
  // Clean X/Twitter format
  title = title.replace(/\s+on X:\s*/, ': ');
  title = title.replace(/\s*\/\s*X\s*$/, '');
  return title.trim();
}

function cleanTitle(title, hostname) {
  if (!title || !hostname) return title || '';

  const friendly = friendlyDomain(hostname);
  const domain   = hostname.replace(/^www\./, '');
  const seps     = [' - ', ' | ', ' — ', ' · ', ' – '];

  for (const sep of seps) {
    const idx = title.lastIndexOf(sep);
    if (idx === -1) continue;
    const suffix     = title.slice(idx + sep.length).trim();
    const suffixLow  = suffix.toLowerCase();
    if (
      suffixLow === domain.toLowerCase() ||
      suffixLow === friendly.toLowerCase() ||
      suffixLow === domain.replace(/\.\w+$/, '').toLowerCase() ||
      domain.toLowerCase().includes(suffixLow) ||
      friendly.toLowerCase().includes(suffixLow)
    ) {
      const cleaned = title.slice(0, idx).trim();
      if (cleaned.length >= 5) return cleaned;
    }
  }
  return title;
}

function smartTitle(title, url) {
  if (!url) return title || '';
  let pathname = '', hostname = '';
  try { const u = new URL(url); pathname = u.pathname; hostname = u.hostname; }
  catch { return title || ''; }

  const titleIsUrl = !title || title === url || title.startsWith(hostname) || title.startsWith('http');

  if ((hostname === 'x.com' || hostname === 'twitter.com' || hostname === 'www.x.com') && pathname.includes('/status/')) {
    const username = pathname.split('/')[1];
    if (username) return titleIsUrl ? `Post by @${username}` : title;
  }

  if (hostname === 'github.com' || hostname === 'www.github.com') {
    const parts = pathname.split('/').filter(Boolean);
    if (parts.length >= 2) {
      const [owner, repo, ...rest] = parts;
      if (rest[0] === 'issues' && rest[1]) return `${owner}/${repo} Issue #${rest[1]}`;
      if (rest[0] === 'pull'   && rest[1]) return `${owner}/${repo} PR #${rest[1]}`;
      if (rest[0] === 'blob' || rest[0] === 'tree') return `${owner}/${repo} — ${rest.slice(2).join('/')}`;
      if (titleIsUrl) return `${owner}/${repo}`;
    }
  }

  if ((hostname === 'www.youtube.com' || hostname === 'youtube.com') && pathname === '/watch') {
    if (titleIsUrl) return 'YouTube Video';
  }

  if ((hostname === 'www.reddit.com' || hostname === 'reddit.com' || hostname === 'old.reddit.com') && pathname.includes('/comments/')) {
    const parts  = pathname.split('/').filter(Boolean);
    const subIdx = parts.indexOf('r');
    if (subIdx !== -1 && parts[subIdx + 1]) {
      if (titleIsUrl) return `r/${parts[subIdx + 1]} post`;
    }
  }

  return title || url;
}


/* ----------------------------------------------------------------
   SVG ICON STRINGS
   ---------------------------------------------------------------- */
const ICONS = {
  tabs:    `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M3 8.25V18a2.25 2.25 0 0 0 2.25 2.25h13.5A2.25 2.25 0 0 0 21 18V8.25m-18 0V6a2.25 2.25 0 0 1 2.25-2.25h13.5A2.25 2.25 0 0 1 21 6v2.25m-18 0h18" /></svg>`,
  close:   `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg>`,
  archive: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M20.25 7.5l-.625 10.632a2.25 2.25 0 0 1-2.247 2.118H6.622a2.25 2.25 0 0 1-2.247-2.118L3.75 7.5m6 4.125l2.25 2.25m0 0l2.25 2.25M12 13.875l2.25-2.25M12 13.875l-2.25 2.25M3.375 7.5h17.25c.621 0 1.125-.504 1.125-1.125v-1.5c0-.621-.504-1.125-1.125-1.125H3.375c-.621 0-1.125.504-1.125 1.125v1.5c0 .621.504 1.125 1.125 1.125Z" /></svg>`,
  focus:   `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="m4.5 19.5 15-15m0 0H8.25m11.25 0v11.25" /></svg>`,
  sleep:   `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M21.752 15.002A9.72 9.72 0 0 1 18 15.75c-5.385 0-9.75-4.365-9.75-9.75 0-1.33.266-2.597.748-3.752A9.753 9.753 0 0 0 3 11.25C3 16.635 7.365 21 12.75 21a9.753 9.753 0 0 0 9.002-5.998Z" /></svg>`,
  snooze:  `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M12 6v6h4.5m3.75 0a8.25 8.25 0 1 1-16.5 0 8.25 8.25 0 0 1 16.5 0Z" /></svg>`,
};


/* ----------------------------------------------------------------
   IN-MEMORY STORE FOR OPEN-TAB GROUPS
   ---------------------------------------------------------------- */
let domainGroups = [];

function renderFreeMemoryButton(tabs, action, label, attrs = '') {
  const count = getFreeMemoryCandidates(tabs).length;
  if (count === 0) return '';

  const noun = count === 1 ? 'tab' : 'tabs';
  return `
    <button class="action-btn free-memory" data-action="${action}" ${attrs}>
      ${ICONS.sleep}
      ${label(count, noun)}
    </button>`;
}

function getDomainCardId(domain) {
  return 'domain-' + domain.replace(/[^a-z0-9]/g, '-');
}

function renderReviewCandidate(tab, group) {
  const title = tab.title || tab.url;
  let hostname = '';
  try { hostname = new URL(tab.url).hostname; } catch {}
  const hasCopies = group.candidates.some(other => other.id !== tab.id && other.url === tab.url);
  if (!reviewSessionWindowIds.includes(tab.windowId)) reviewSessionWindowIds.push(tab.windowId);
  const copyLabel = hasCopies ? ` · Window ${reviewSessionWindowIds.indexOf(tab.windowId) + 1} · Tab ${(tab.index ?? 0) + 1}` : '';
  const attrs = `data-review-tab-id="${tab.id}" ${reviewBusy ? 'disabled' : ''}`;
  return `<div class="review-tab" data-review-row-id="${tab.id}">
    <div class="review-tab-info">
      <button class="review-tab-title" data-action="review-focus" data-review-tab-id="${tab.id}" title="${escapeHtml(tab.url)}">${escapeHtml(title)}</button>
      <span class="review-tab-meta">${escapeHtml(hostname)} · Last opened ${formatInactiveDuration(tab.lastAccessed)} ago${escapeHtml(copyLabel)}</span>
    </div>
    <div class="review-tab-actions" aria-label="Actions for ${escapeHtml(title)}">
      <button class="action-btn review-close" data-action="review-close" ${attrs}>Close</button>
      <button class="action-btn review-save" data-action="review-save" ${attrs}>Save &amp; close</button>
      <button class="action-btn review-keep" data-action="review-keep" ${attrs}>Keep 30d</button>
    </div>
    ${tab.error ? `<p class="review-tab-error" role="alert">${escapeHtml(tab.error)}</p>` : ''}
  </div>`;
}

function renderNeedsReview() {
  const reviewGroups = getReviewSessionGroups();
  if (reviewGroups.length === 0) return '';

  const groupCount = reviewGroups.length;
  const tabCount = reviewGroups.reduce((total, group) => total + getRemainingReviewTabs(group).length, 0);
  const summary = tabCount === 0 ? 'All reviewed for now' : `${groupCount} group${groupCount === 1 ? '' : 's'} · ${tabCount} tab${tabCount === 1 ? '' : 's'} need review`;

  const rows = reviewGroups.map((group, index) => {
    const { label } = group;
    const candidates = getRemainingReviewTabs(group);
    const domain = encodeURIComponent(group.domain);
    const oldestFor = candidates.length ? formatInactiveDuration(Math.min(...candidates.map(tab => tab.lastAccessed))) : '';
    const count = candidates.length;
    const expanded = expandedReviewDomain === group.domain;
    const panelId = `review-group-${index}`;

    return `
      <div class="needs-review-group${expanded ? ' is-open' : ''}">
      <div class="needs-review-row">
        <div class="needs-review-copy">
          <strong>${escapeHtml(label)}</strong>
          <span>${count ? `${count} tab${count === 1 ? '' : 's'} need review · oldest ${oldestFor}` : 'All reviewed'}</span>
        </div>
        <div class="needs-review-actions">
          <button class="action-btn review-tabs" data-action="review-tabs" data-review-domain="${escapeHtml(domain)}" aria-expanded="${expanded}" aria-controls="${panelId}" aria-label="${expanded ? 'Collapse' : 'Review'} ${escapeHtml(label)}">${expanded ? 'Collapse' : 'Review'}</button>
        </div>
      </div>
      <div class="review-group-body" id="${panelId}" ${expanded ? '' : 'hidden'}>
        ${candidates.length ? candidates.map(tab => renderReviewCandidate(tab, group)).join('') : '<p class="review-complete" role="status">All reviewed. Choose another group when you are ready.</p>'}
        ${candidates.length ? '<p class="review-hint">Keep 30d leaves tabs open and hides the same URL from review for 30 days.</p>' : ''}
      </div>
      </div>`;
  }).join('');

  return `
    <section class="needs-review${isNeedsReviewExpanded ? ' is-expanded' : ''}" aria-label="Needs review">
      <div class="needs-review-summary">
        <div>
          <div class="needs-review-heading">Needs review</div>
          <span>${summary}</span>
        </div>
        <button class="needs-review-toggle" data-action="toggle-needs-review" aria-expanded="${isNeedsReviewExpanded}" aria-label="${isNeedsReviewExpanded ? 'Collapse' : 'Show'} Needs review">
          <span>${isNeedsReviewExpanded ? 'Collapse' : 'Show'}</span>
          <span class="needs-review-toggle-chevron" aria-hidden="true">⌄</span>
        </button>
      </div>
      ${isNeedsReviewExpanded ? `<div class="needs-review-list">${rows}</div>` : ''}
    </section>`;
}

function renderNeedsReviewMount({ hidden = Boolean(getTabSearchQuery()) } = {}) {
  const needsReviewMount = document.getElementById('needsReviewMount');
  if (!needsReviewMount) return;

  const focused = needsReviewMount.contains(document.activeElement) ? document.activeElement : null;
  const focusKey = focused ? { ...focused.dataset } : null;
  needsReviewMount.innerHTML = hidden ? '' : renderNeedsReview();
  if (focusKey && !hidden) {
    [...needsReviewMount.querySelectorAll('button')].find(button =>
      button.dataset.action === focusKey.action &&
      button.dataset.reviewTabId === focusKey.reviewTabId &&
      button.dataset.reviewDomain === focusKey.reviewDomain
    )?.focus({ preventScroll: true });
  }
}


/* ----------------------------------------------------------------
   HELPER: filter out browser-internal pages
   ---------------------------------------------------------------- */

/**
 * getRealTabs()
 *
 * Returns tabs that are real web pages — no chrome://, extension
 * pages, about:blank, etc.
 */
function getRealTabs() {
  return openTabs.filter(t => {
    const url = t.url || '';
    return (
      !url.startsWith('chrome://') &&
      !url.startsWith('chrome-extension://') &&
      !url.startsWith('about:') &&
      !url.startsWith('edge://') &&
      !url.startsWith('brave://')
    );
  });
}

/**
 * checkTabOutDupes()
 *
 * Counts how many Tab Out pages are open. If more than 1,
 * shows a banner offering to close the extras.
 */
function checkTabOutDupes() {
  const tabOutTabs = openTabs.filter(t => t.isTabOut);
  const banner  = document.getElementById('tabOutDupeBanner');
  const countEl = document.getElementById('tabOutDupeCount');
  if (!banner) return;

  if (tabOutTabs.length > 1) {
    if (countEl) countEl.textContent = tabOutTabs.length;
    banner.style.display = 'flex';
  } else {
    banner.style.display = 'none';
  }
}


/* ----------------------------------------------------------------
   OVERFLOW CHIPS ("+N more" expand button in domain cards)
   ---------------------------------------------------------------- */

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatMemory(bytes) {
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(mb >= 10 * 1024 ? 0 : 1)} GB`;
  return `${Math.round(mb)} MB`;
}

function renderSystemMemoryStat(label, value, detail = '') {
  return `
    <div class="system-memory-stat">
      <div class="system-memory-label">${escapeHtml(label)}</div>
      <div class="system-memory-value">${escapeHtml(value)}</div>
      ${detail ? `<div class="system-memory-detail">${escapeHtml(detail)}</div>` : ''}
    </div>`;
}

function renderSystemMemoryUnavailable(message) {
  const statsEl = document.getElementById('systemMemoryStats');
  const usageEl = document.getElementById('systemMemoryUsage');
  if (usageEl) usageEl.textContent = '';
  if (statsEl) {
    statsEl.innerHTML = `
      <div class="system-memory-status">
        ${escapeHtml(message)}
      </div>`;
  }
}

async function renderSystemMemoryPanel({ silent = false } = {}) {
  const panel = document.getElementById('systemMemoryPanel');
  const statsEl = document.getElementById('systemMemoryStats');
  const usageEl = document.getElementById('systemMemoryUsage');
  if (!panel || !statsEl) return;

  if (!silent) {
    statsEl.innerHTML = '<div class="system-memory-loading">Loading memory snapshot...</div>';
    if (usageEl) usageEl.textContent = '';
  }

  if (!hasSystemMemoryApi()) {
    if (!silent) renderSystemMemoryUnavailable('chrome.system.memory is unavailable in this context.');
    return;
  }

  const rawInfo = await getSystemMemoryInfo();
  const snapshot = normalizeSystemMemoryInfo(rawInfo);
  if (!snapshot) {
    if (!silent) renderSystemMemoryUnavailable('Could not read system memory snapshot.');
    return;
  }

  if (usageEl) usageEl.textContent = `${snapshot.usedPercent.toFixed(1)}% used`;
  statsEl.innerHTML = [
    renderSystemMemoryStat('Used', formatMemory(snapshot.usedCapacity)),
    renderSystemMemoryStat('Available', formatMemory(snapshot.availableCapacity)),
    renderSystemMemoryStat('Total', formatMemory(snapshot.capacity)),
  ].join('');
}

function refreshSystemMemoryAfterSleep() {
  setTimeout(() => {
    void renderSystemMemoryPanel({ silent: true });
  }, 500);
}

function getTabStateTone(tab) {
  if (tab.discarded) return 'sleeping';
  if (tab.frozen) return 'frozen';
  return 'live';
}

function getTabStateTitle(tab) {
  if (tab.discarded && tab.freedByTabOut) {
    return 'Freed by Tab Out: this tab is asleep and will reload when selected.';
  }
  if (tab.discarded) {
    return 'Sleeping tab: Chrome has released this tab from memory. It will reload when selected.';
  }
  if (tab.frozen) {
    return 'Frozen tab: Chrome has paused this tab to reduce work.';
  }
  if (tab.active) {
    return 'Live tab: selected in its Chrome window';
  }
  return 'Live background tab: open but not selected in its Chrome window';
}

function renderTabStateBar(tab) {
  const tone = getTabStateTone(tab);
  const title = getTabStateTitle(tab);
  return `<span class="chip-state-bar chip-state-${tone}" title="${escapeHtml(title)}" aria-label="${escapeHtml(title)}"></span>`;
}

// Chrome serves cached icons (or its default icon) from the extension origin.
function localFaviconUrl(pageUrl) {
  try {
    const page = new URL(pageUrl);
    if (page.protocol !== 'https:' && page.protocol !== 'http:') return '';
    const icon = new URL(chrome.runtime.getURL('/_favicon/'));
    icon.searchParams.set('pageUrl', page.href);
    icon.searchParams.set('size', '16');
    return icon.href;
  } catch {
    return '';
  }
}

function renderTabChip(tab, groupDomain, urlCounts = {}, { showDomain = false } = {}) {
  let label = cleanTitle(smartTitle(stripTitleNoise(tab.title || ''), tab.url), groupDomain || '');
  // For localhost tabs, prepend port number so you can tell projects apart
  try {
    const parsed = new URL(tab.url);
    if (parsed.hostname === 'localhost' && parsed.port) label = `${parsed.port} ${label}`;
  } catch {}

  const count    = urlCounts[tab.url] || 1;
  const dupeTag  = count > 1 ? ` <span class="chip-dupe-badge">(${count}x)</span>` : '';
  const classes = [
    'page-chip',
    'clickable',
    count > 1 ? 'chip-has-dupes' : '',
    tab.active ? 'is-active-tab' : '',
    tab.discarded && tab.freedByTabOut ? 'is-freed-tab' : '',
    tab.discarded ? 'is-sleeping-tab' : '',
  ].filter(Boolean).join(' ');
  const safeUrl   = escapeHtml(tab.url || '');
  const safeTabId = escapeHtml(tab.id ?? '');
  const safeTitle = escapeHtml(label);
  let domain = '';
  try { domain = new URL(tab.url).hostname; } catch {}
  const faviconUrl = localFaviconUrl(tab.url);
  const domainMeta = showDomain && domain
    ? `<span class="chip-domain">${escapeHtml(friendlyDomain(domain) || domain)}</span>`
    : '';

  return `<div class="${classes}" data-action="focus-tab" data-tab-id="${safeTabId}" data-tab-url="${safeUrl}" title="${safeTitle}">
    <span class="chip-state-stack">
      ${faviconUrl ? `<img class="chip-favicon" src="${escapeHtml(faviconUrl)}" alt="">` : ''}
      ${renderTabStateBar(tab)}
    </span>
    <span class="chip-title-block">
      <span class="chip-text">${safeTitle}${dupeTag}</span>
      ${domainMeta}
    </span>
    <div class="chip-actions">
      <button class="chip-action chip-save" data-action="defer-single-tab" data-tab-url="${safeUrl}" data-tab-title="${safeTitle}" title="Save for later">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M17.593 3.322c1.1.128 1.907 1.077 1.907 2.185V21L12 17.25 4.5 21V5.507c0-1.108.806-2.057 1.907-2.185a48.507 48.507 0 0 1 11.186 0Z" /></svg>
      </button>
      <button class="chip-action chip-close" data-action="close-single-tab" data-tab-url="${safeUrl}" title="Close this tab">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2.5" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg>
      </button>
    </div>
  </div>`;
}

function getTabSearchQuery() {
  return document.getElementById('tabSearch')?.value.trim() || '';
}

function getTabSearchTerms(query = getTabSearchQuery()) {
  return query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
}

function getTabSearchText(tab) {
  let domain = '';
  try { domain = new URL(tab.url).hostname; } catch {}
  return [tab.title || '', tab.url || '', domain].join(' ').toLocaleLowerCase();
}

function getTabSearchResults(query = getTabSearchQuery()) {
  const terms = getTabSearchTerms(query);
  if (terms.length === 0) return [];
  return getRealTabs().filter(tab => {
    const searchableText = getTabSearchText(tab);
    return terms.every(term => searchableText.includes(term));
  });
}

function getTabSearchDomain(tab) {
  try {
    return tab.url?.startsWith('file://') ? 'local-files' : new URL(tab.url).hostname;
  } catch {
    return '';
  }
}

function renderTabSearchResults(query = getTabSearchQuery()) {
  const matchingTabs = getTabSearchResults(query);
  if (matchingTabs.length === 0) {
    return `<div class="tab-search-empty">No open tabs match “${escapeHtml(query)}”</div>`;
  }

  const urlCounts = {};
  for (const tab of matchingTabs) urlCounts[tab.url] = (urlCounts[tab.url] || 0) + 1;
  const chips = matchingTabs.map(tab => renderTabChip(
    tab,
    getTabSearchDomain(tab),
    urlCounts,
    { showDomain: true }
  )).join('');

  return `
    <div class="mission-card search-results-card has-neutral-bar">
      <div class="status-bar"></div>
      <div class="mission-content">
        <div class="mission-top">
          <span class="mission-name">Search results</span>
          <span class="open-tabs-badge">${matchingTabs.length} match${matchingTabs.length !== 1 ? 'es' : ''}</span>
        </div>
        <div class="mission-pages">${chips}</div>
      </div>
    </div>`;
}

function renderOpenTabsView() {
  const openTabsSection = document.getElementById('openTabsSection');
  const openTabsMissionsEl = document.getElementById('openTabsMissions');
  const openTabsSectionTitle = document.getElementById('openTabsSectionTitle');
  if (!openTabsSection || !openTabsMissionsEl) return;

  if (domainGroups.length === 0 && getReviewSessionGroups().length === 0) {
    openTabsSection.style.display = 'none';
    return;
  }

  const query = getTabSearchQuery();
  if (openTabsSectionTitle) openTabsSectionTitle.textContent = 'Open tabs';
  renderOpenTabsSectionCount();
  openTabsMissionsEl.classList.toggle('search-active', Boolean(query));
  renderNeedsReviewMount({ hidden: Boolean(query) });
  openTabsMissionsEl.innerHTML = query
    ? renderTabSearchResults(query)
    : domainGroups.map(g => renderDomainCard(g)).join('');
  openTabsSection.style.display = 'block';
}

function updateTabChipState(chip, tab) {
  if (!chip || !tab) return;

  chip.classList.toggle('is-active-tab', Boolean(tab.active));
  chip.classList.toggle('is-freed-tab', Boolean(tab.discarded && tab.freedByTabOut));
  chip.classList.toggle('is-sleeping-tab', Boolean(tab.discarded));

  const bar = chip.querySelector('.chip-state-bar');
  if (!bar) return;

  const tone = getTabStateTone(tab);
  const title = getTabStateTitle(tab);
  bar.className = `chip-state-bar chip-state-${tone}`;
  bar.title = title;
  bar.setAttribute('aria-label', title);
}

function updateVisibleTabStates() {
  const tabsById = new Map(openTabs.map(tab => [String(tab.id), tab]));
  document.querySelectorAll('.page-chip[data-tab-id]').forEach(chip => {
    const tab = tabsById.get(chip.dataset.tabId);
    if (tab) updateTabChipState(chip, tab);
  });
}

function renderOpenTabsSectionCount() {
  const openTabsSectionCount = document.getElementById('openTabsSectionCount');
  if (!openTabsSectionCount) return;

  const query = getTabSearchQuery();
  if (query) {
    openTabsSectionCount.textContent = '';
    return;
  }

  const realTabs = getRealTabs();
  const globalFreeMemoryButton = renderFreeMemoryButton(
    realTabs,
    'free-memory-all',
    (count) => `Sleep ${count} inactive tab${count !== 1 ? 's' : ''}`
  );
  const { duplicateCount } = getDuplicateTabInfo(realTabs);
  const globalDeduplicateButton = duplicateCount > 0
    ? `<button class="action-btn" data-action="dedup-all-keep-one">Review ${duplicateCount} duplicate${duplicateCount !== 1 ? 's' : ''}</button>`
    : '';
  openTabsSectionCount.innerHTML = [
    `${domainGroups.length} domain${domainGroups.length !== 1 ? 's' : ''}`,
    globalFreeMemoryButton,
    globalDeduplicateButton,
  ].filter(Boolean).join(' &nbsp;&middot;&nbsp; ');
}

function getCurrentTabsForGroup(group, { fallbackToSnapshot = false } = {}) {
  const tabsById = new Map(openTabs.map(tab => [tab.id, tab]));
  return (group.tabs || [])
    .map(tab => tabsById.get(tab.id) || (fallbackToSnapshot ? tab : null))
    .filter(Boolean);
}

function updateDomainFreeMemoryButton(group) {
  const stableId = getDomainCardId(group.domain);
  const card = document.querySelector(`.mission-card[data-domain-id="${stableId}"]`);
  const actions = card && card.querySelector('.actions');
  if (!actions) return;

  const nextHtml = renderFreeMemoryButton(
    getCurrentTabsForGroup(group, { fallbackToSnapshot: true }),
    'free-memory-domain',
    (count, noun) => `Sleep ${count} ${noun}`,
    `data-domain-id="${stableId}"`
  ).trim();
  const existing = actions.querySelector('.action-btn.free-memory[data-action="free-memory-domain"]');

  if (existing && nextHtml) {
    existing.outerHTML = nextHtml;
  } else if (existing) {
    existing.remove();
  } else if (nextHtml) {
    actions.insertAdjacentHTML('afterbegin', nextHtml);
  }
}

function refreshSleepActionUi(changedGroup = null) {
  updateVisibleTabStates();
  renderOpenTabsSectionCount();

  if (changedGroup) {
    updateDomainFreeMemoryButton(changedGroup);
  } else {
    domainGroups.forEach(updateDomainFreeMemoryButton);
  }
}

function getSleepToast(result, label) {
  if (result.slept > 0) {
    return `Put ${result.slept} ${label}${result.slept !== 1 ? 's' : ''} to sleep`;
  }

  return `No ${label}${label.endsWith('tab') ? 's' : ''} to sleep`;
}

function buildOverflowChips(hiddenTabs, urlCounts = {}) {
  const hiddenChips = hiddenTabs.map(tab => {
    return renderTabChip(tab, '', urlCounts);
  }).join('');

  return `
    <div class="page-chips-overflow" style="display:none">${hiddenChips}</div>
    <div class="page-chip page-chip-overflow clickable" data-action="expand-chips">
      <span class="chip-text">+${hiddenTabs.length} more</span>
    </div>`;
}


/* ----------------------------------------------------------------
   DOMAIN CARD RENDERER
   ---------------------------------------------------------------- */

/**
 * renderDomainCard(group, groupIndex)
 *
 * Builds the HTML for one domain group card.
 * group = { domain: string, tabs: [{ url, title, id, windowId, active }] }
 */
function renderDomainCard(group) {
  const tabs      = group.tabs || [];
  const tabCount  = tabs.length;
  const isLanding = group.domain === '__landing-pages__';
  const stableId  = getDomainCardId(group.domain);

  // Count duplicates (exact URL match)
  const urlCounts = {};
  for (const tab of tabs) urlCounts[tab.url] = (urlCounts[tab.url] || 0) + 1;
  const dupeUrls   = Object.entries(urlCounts).filter(([, c]) => c > 1);
  const hasDupes   = dupeUrls.length > 0;
  const totalExtras = dupeUrls.reduce((s, [, c]) => s + c - 1, 0);

  const tabBadge = `<span class="open-tabs-badge">
    ${ICONS.tabs}
    ${tabCount} tab${tabCount !== 1 ? 's' : ''} open
  </span>`;

  const dupeBadge = hasDupes
    ? `<span class="open-tabs-badge" style="color:var(--accent-amber);background:rgba(200,113,58,0.08);">
        ${totalExtras} duplicate${totalExtras !== 1 ? 's' : ''}
      </span>`
    : '';

  // Deduplicate for display: show each URL once, with (Nx) badge if duped
  const seen = new Set();
  const uniqueTabs = [];
  for (const tab of tabs) {
    if (!seen.has(tab.url)) { seen.add(tab.url); uniqueTabs.push(tab); }
  }

  const visibleTabs = uniqueTabs.slice(0, 8);
  const extraCount  = uniqueTabs.length - visibleTabs.length;

  const pageChips = visibleTabs.map(tab => {
    return renderTabChip(tab, group.domain, urlCounts);
  }).join('') + (extraCount > 0 ? buildOverflowChips(uniqueTabs.slice(8), urlCounts) : '');

  let actionsHtml = renderFreeMemoryButton(
    tabs,
    'free-memory-domain',
    (count, noun) => `Sleep ${count} ${noun}`,
    `data-domain-id="${stableId}"`
  );

  if (hasDupes) {
    const dupeUrlsEncoded = dupeUrls.map(([url]) => encodeURIComponent(url)).join(',');
    actionsHtml += `
      <button class="action-btn" data-action="dedup-keep-one" data-dupe-urls="${dupeUrlsEncoded}">
        Close ${totalExtras} duplicate${totalExtras !== 1 ? 's' : ''}
      </button>`;
  }

  return `
    <div class="mission-card domain-card ${hasDupes ? 'has-amber-bar' : 'has-neutral-bar'}" data-domain-id="${stableId}">
      <div class="status-bar"></div>
      <div class="mission-content">
        <div class="mission-top">
          <span class="mission-name">${isLanding ? 'Homepages' : (group.label || friendlyDomain(group.domain))}</span>
          ${tabBadge}
          ${dupeBadge}
        </div>
        <div class="mission-pages">${pageChips}</div>
        <div class="actions">${actionsHtml}</div>
      </div>
      <div class="mission-meta">
        <div class="mission-page-count">${tabCount}</div>
        <div class="mission-page-label">tabs</div>
      </div>
    </div>`;
}


/* ----------------------------------------------------------------
   SAVED FOR LATER — Render Checklist Column
   ---------------------------------------------------------------- */

/**
 * renderDeferredColumn()
 *
 * Reads saved tabs from chrome.storage.local and renders the right-side
 * "Saved for Later" checklist column. Shows active items as a checklist
 * and completed items in a collapsible archive.
 */
async function renderDeferredColumn() {
  const column         = document.getElementById('deferredColumn');
  const list           = document.getElementById('deferredList');
  const empty          = document.getElementById('deferredEmpty');
  const countEl        = document.getElementById('deferredCount');
  const archiveEl      = document.getElementById('deferredArchive');
  const archiveCountEl = document.getElementById('archiveCount');
  const archiveList    = document.getElementById('archiveList');

  if (!column) return;

  try {
    const { active, archived } = await getSavedTabs();

    // Hide the entire column if there's nothing to show
    if (active.length === 0 && archived.length === 0) {
      column.style.display = 'none';
      return;
    }

    column.style.display = 'block';

    // Render active checklist items
    if (active.length > 0) {
      countEl.textContent = `${active.length} item${active.length !== 1 ? 's' : ''}`;
      list.innerHTML = active.map(item => renderDeferredItem(item)).join('');
      list.style.display = 'block';
      empty.style.display = 'none';
    } else {
      list.style.display = 'none';
      countEl.textContent = '';
      empty.style.display = 'block';
    }

    // Render archive section
    if (archived.length > 0) {
      archiveCountEl.textContent = `(${archived.length})`;
      archiveList.innerHTML = archived.map(item => renderArchiveItem(item)).join('');
      archiveEl.style.display = 'block';
    } else {
      archiveEl.style.display = 'none';
    }

  } catch (err) {
    console.warn('[tab-out] Could not load saved tabs:', err);
    column.style.display = 'none';
  }
}

/**
 * renderDeferredItem(item)
 *
 * Builds HTML for one active checklist item: checkbox, title link,
 * domain, time ago, dismiss button.
 */
function savedLinkUrl(url) {
  try {
    return ['http:', 'https:', 'file:'].includes(new URL(url).protocol) ? escapeHtml(url) : '#';
  } catch { return '#'; }
}

function renderDeferredItem(item) {
  let domain = '';
  try { domain = new URL(item.url).hostname.replace(/^www\./, ''); } catch {}
  const faviconUrl = localFaviconUrl(item.url);
  const ago = timeAgo(item.savedAt);

  return `
    <div class="deferred-item" data-deferred-id="${escapeHtml(item.id)}">
      <input type="checkbox" class="deferred-checkbox" data-action="check-deferred" data-deferred-id="${escapeHtml(item.id)}">
      <div class="deferred-info">
        <a href="${savedLinkUrl(item.url)}" target="_blank" rel="noopener" class="deferred-title" title="${escapeHtml(item.title || '')}">
          ${faviconUrl ? `<img src="${escapeHtml(faviconUrl)}" alt="" style="width:14px;height:14px;vertical-align:-2px;margin-right:4px">` : ''}${escapeHtml(item.title || item.url)}
        </a>
        <div class="deferred-meta">
          <span>${escapeHtml(domain)}</span>
          <span>${ago}</span>
        </div>
      </div>
      <button class="deferred-dismiss" data-action="dismiss-deferred" data-deferred-id="${escapeHtml(item.id)}" title="Dismiss">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg>
      </button>
    </div>`;
}

/**
 * renderArchiveItem(item)
 *
 * Builds HTML for one completed/archived item (simpler: just title + date).
 */
function renderArchiveItem(item) {
  const ago = item.completedAt ? timeAgo(item.completedAt) : timeAgo(item.savedAt);
  return `
    <div class="archive-item">
      <a href="${savedLinkUrl(item.url)}" target="_blank" rel="noopener" class="archive-item-title" title="${escapeHtml(item.title || '')}">
        ${escapeHtml(item.title || item.url)}
      </a>
      <span class="archive-item-date">${ago}</span>
    </div>`;
}


/* ----------------------------------------------------------------
   MAIN DASHBOARD RENDERER
   ---------------------------------------------------------------- */

/**
 * renderStaticDashboard()
 *
 * The main render function:
 * 1. Paints greeting + date
 * 2. Fetches open tabs via chrome.tabs.query()
 * 3. Groups tabs by domain (with landing pages pulled out to their own group)
 * 4. Renders domain cards
 * 5. Updates footer stats
 * 6. Renders the "Saved for Later" checklist
 */
async function renderStaticDashboard() {
  // --- Header ---
  const greetingEl = document.getElementById('greeting');
  const dateEl     = document.getElementById('dateDisplay');
  if (greetingEl) greetingEl.textContent = getGreeting();
  if (dateEl)     dateEl.textContent     = getDateDisplay();

  // --- Fetch tabs ---
  await Promise.all([fetchOpenTabs(), loadReviewSnoozes()]);
  const realTabs = getRealTabs();

  // --- Group tabs by domain ---
  // Landing pages (Gmail inbox, Twitter home, etc.) get their own special group
  // so they can be closed together without affecting content tabs on the same domain.
  const LANDING_PAGE_PATTERNS = [
    { hostname: 'mail.google.com', test: (p, h) =>
        !h.includes('#inbox/') && !h.includes('#sent/') && !h.includes('#search/') },
    { hostname: 'x.com',               pathExact: ['/home'] },
    { hostname: 'www.linkedin.com',    pathExact: ['/'] },
    { hostname: 'github.com',          pathExact: ['/'] },
    { hostname: 'www.youtube.com',     pathExact: ['/'] },
    // Merge personal patterns from config.local.js (if it exists)
    ...(typeof LOCAL_LANDING_PAGE_PATTERNS !== 'undefined' ? LOCAL_LANDING_PAGE_PATTERNS : []),
  ];

  function isLandingPage(url) {
    try {
      const parsed = new URL(url);
      return LANDING_PAGE_PATTERNS.some(p => {
        // Support both exact hostname and suffix matching (for wildcard subdomains)
        const hostnameMatch = p.hostname
          ? parsed.hostname === p.hostname
          : p.hostnameEndsWith
            ? parsed.hostname.endsWith(p.hostnameEndsWith)
            : false;
        if (!hostnameMatch) return false;
        if (p.test)       return p.test(parsed.pathname, url);
        if (p.pathPrefix) return parsed.pathname.startsWith(p.pathPrefix);
        if (p.pathExact)  return p.pathExact.includes(parsed.pathname);
        return parsed.pathname === '/';
      });
    } catch { return false; }
  }

  domainGroups = [];
  const groupMap    = {};
  const landingTabs = [];

  // Custom group rules from config.local.js (if any)
  const customGroups = typeof LOCAL_CUSTOM_GROUPS !== 'undefined' ? LOCAL_CUSTOM_GROUPS : [];

  // Check if a URL matches a custom group rule; returns the rule or null
  function matchCustomGroup(url) {
    try {
      const parsed = new URL(url);
      return customGroups.find(r => {
        const hostMatch = r.hostname
          ? parsed.hostname === r.hostname
          : r.hostnameEndsWith
            ? parsed.hostname.endsWith(r.hostnameEndsWith)
            : false;
        if (!hostMatch) return false;
        if (r.pathPrefix) return parsed.pathname.startsWith(r.pathPrefix);
        return true; // hostname matched, no path filter
      }) || null;
    } catch { return null; }
  }

  for (const tab of realTabs) {
    try {
      if (isLandingPage(tab.url)) {
        landingTabs.push(tab);
        continue;
      }

      // Check custom group rules first (e.g. merge subdomains, split by path)
      const customRule = matchCustomGroup(tab.url);
      if (customRule) {
        const key = customRule.groupKey;
        if (!groupMap[key]) groupMap[key] = { domain: key, label: customRule.groupLabel, tabs: [] };
        groupMap[key].tabs.push(tab);
        continue;
      }

      let hostname;
      if (tab.url && tab.url.startsWith('file://')) {
        hostname = 'local-files';
      } else {
        hostname = new URL(tab.url).hostname;
      }
      if (!hostname) continue;

      if (!groupMap[hostname]) groupMap[hostname] = { domain: hostname, tabs: [] };
      groupMap[hostname].tabs.push(tab);
    } catch {
      // Skip malformed URLs
    }
  }

  if (landingTabs.length > 0) {
    groupMap['__landing-pages__'] = { domain: '__landing-pages__', tabs: landingTabs };
  }

  // Sort: landing pages first, then domains from landing page sites, then by tab count
  // Collect exact hostnames and suffix patterns for priority sorting
  const landingHostnames = new Set(LANDING_PAGE_PATTERNS.map(p => p.hostname).filter(Boolean));
  const landingSuffixes = LANDING_PAGE_PATTERNS.map(p => p.hostnameEndsWith).filter(Boolean);
  function isLandingDomain(domain) {
    if (landingHostnames.has(domain)) return true;
    return landingSuffixes.some(s => domain.endsWith(s));
  }
  domainGroups = Object.values(groupMap).sort((a, b) => {
    const aIsLanding = a.domain === '__landing-pages__';
    const bIsLanding = b.domain === '__landing-pages__';
    if (aIsLanding !== bIsLanding) return aIsLanding ? -1 : 1;

    const aIsPriority = isLandingDomain(a.domain);
    const bIsPriority = isLandingDomain(b.domain);
    if (aIsPriority !== bIsPriority) return aIsPriority ? -1 : 1;

    return b.tabs.length - a.tabs.length;
  });

  // --- Render open tabs ---
  renderOpenTabsView();

  // --- Footer stats ---
  const statTabs = document.getElementById('statTabs');
  if (statTabs) statTabs.textContent = openTabs.length;

  // --- System memory snapshot ---
  await renderSystemMemoryPanel();

  // --- Check for duplicate Tab Out tabs ---
  checkTabOutDupes();

  // --- Render "Saved for Later" column ---
  await renderDeferredColumn();
}

async function renderDashboard() {
  await renderStaticDashboard();
}


/* ----------------------------------------------------------------
   EVENT HANDLERS — using event delegation

   One listener on document handles ALL button clicks.
   Think of it as one security guard watching the whole building
   instead of one per door.
   ---------------------------------------------------------------- */

document.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'k') return;

  const target = e.target;
  if (target && typeof target.matches === 'function' && target.matches('input, textarea, select, [contenteditable="true"]')) return;

  const searchInput = document.getElementById('tabSearch');
  if (!searchInput) return;
  e.preventDefault();
  searchInput.focus();
});

document.addEventListener('mousedown', (e) => {
  const trigger = e.target.closest?.('[data-action="focus-tab-search"]');
  if (!trigger) return;

  e.preventDefault();
  document.getElementById('tabSearch')?.focus();
});

document.addEventListener('input', (e) => {
  if (e.target.id !== 'tabSearch') return;
  renderOpenTabsView();
});

async function getLiveSearchTab(tabId, url) {
  if (!Number.isInteger(tabId) || tabId < 0 || !url) return null;
  try {
    const tab = await chrome.tabs.get(tabId);
    // A navigation in progress can still report the old committed URL.
    return tab.url === url && (!tab.pendingUrl || tab.pendingUrl === url) ? tab : null;
  } catch {
    return null;
  }
}

async function handleSearchTabAction(action, chip, actionEl) {
  const tabId = chip.dataset.tabId ? Number(chip.dataset.tabId) : NaN;
  const url = chip.dataset.tabUrl;
  const refreshWithToast = async message => {
    await renderStaticDashboard();
    showToast(message);
  };

  if (!await getLiveSearchTab(tabId, url)) {
    await refreshWithToast('This tab changed or closed');
    return;
  }

  if (action === 'focus-tab') {
    try {
      await focusTabById(tabId);
    } catch {
      await refreshWithToast('Could not switch to this tab');
    }
    return;
  }

  const saving = action === 'defer-single-tab';
  if (saving) {
    try {
      await saveTabForLater({ url, title: actionEl.dataset.tabTitle || url });
    } catch {
      showToast('Failed to save tab');
      return;
    }

    // The selected tab may have navigated while the saved-list write was pending.
    if (!await getLiveSearchTab(tabId, url)) {
      await refreshWithToast('Saved for later; this tab changed or closed');
      return;
    }
  }

  try {
    await chrome.tabs.remove(tabId);
  } catch {
    await refreshWithToast(saving ? 'Saved for later; could not close this tab' : 'Could not close this tab');
    return;
  }

  if (!saving) {
    const rect = chip.getBoundingClientRect();
    shootConfetti(rect.left + rect.width / 2, rect.top + rect.height / 2);
    playCloseSound();
  }
  await refreshWithToast(saving ? 'Saved for later' : 'Tab closed');
}

document.addEventListener('click', async (e) => {
  // Walk up the DOM to find the nearest element with data-action
  const actionEl = e.target.closest('[data-action]');
  if (!actionEl) return;

  const action = actionEl.dataset.action;

  // Search renders individual tabs; grouped cards retain their URL-level actions.
  const searchChip = actionEl.closest('.search-results-card .page-chip');
  if (searchChip && ['focus-tab', 'close-single-tab', 'defer-single-tab'].includes(action)) {
    await handleSearchTabAction(action, searchChip, actionEl);
    return;
  }

  if (action === 'focus-tab-search') {
    document.getElementById('tabSearch')?.focus();
    return;
  }

  if (action === 'clear-tab-search') {
    const searchInput = document.getElementById('tabSearch');
    if (!searchInput) return;
    searchInput.value = '';
    renderOpenTabsView();
    searchInput.focus();
    return;
  }

  // ---- Close duplicate Tab Out tabs ----
  if (action === 'close-tabout-dupes') {
    await closeTabOutDupes();
    playCloseSound();
    const banner = document.getElementById('tabOutDupeBanner');
    if (banner) {
      banner.style.transition = 'opacity 0.4s';
      banner.style.opacity = '0';
      setTimeout(() => { banner.style.display = 'none'; banner.style.opacity = '1'; }, 400);
    }
    showToast('Closed extra Tab Out tabs');
    return;
  }

  // ---- Refresh system memory snapshot ----
  if (action === 'refresh-system-memory') {
    await renderSystemMemoryPanel();
    return;
  }

  if (action === 'toggle-needs-review') {
    isNeedsReviewExpanded = !isNeedsReviewExpanded;
    renderNeedsReviewMount();
    return;
  }

  if (action === 'review-tabs') {
    const domain = decodeURIComponent(actionEl.dataset.reviewDomain || '');
    expandedReviewDomain = expandedReviewDomain === domain ? null : domain;
    renderNeedsReviewMount();
    return;
  }

  if (action === 'review-focus') {
    const candidate = findReviewTab(Number(actionEl.dataset.reviewTabId));
    if (!candidate) return;
    try {
      const tabs = await chrome.tabs.query({});
      const target = tabs.find(tab => tab.id === candidate.id && tab.url === candidate.url);
      if (!target) throw new Error('This tab has changed or closed. Refresh Tab Out to update the list.');
      await focusTabById(target.id);
    } catch (error) {
      candidate.error = error.message || 'Could not open this tab. Try again.';
      renderNeedsReviewMount();
    }
    return;
  }

  if (['review-close', 'review-save', 'review-keep'].includes(action)) {
    await handleReviewAction(action, Number(actionEl.dataset.reviewTabId));
    return;
  }

  if (action === 'undo-review') {
    await undoReviewAction();
    return;
  }

  if (action === 'dedup-all-keep-one') {
    await openDuplicateReview();
    return;
  }

  if (action === 'close-duplicate-review') {
    closeDuplicateReview();
    return;
  }

  if (action === 'keep-duplicate-tab') {
    const url = decodeURIComponent(actionEl.dataset.duplicateUrl || '');
    if (!url || !actionEl.dataset.tabId) return;
    duplicateReviewKeepTabIds.set(url, actionEl.dataset.tabId);
    renderDuplicateReview();
    return;
  }

  if (action === 'close-duplicate-tab') {
    const url = decodeURIComponent(actionEl.dataset.duplicateUrl || '');
    const tabId = Number(actionEl.dataset.tabId);
    const keepTabId = duplicateReviewKeepTabIds.get(url);
    if (!url || !Number.isFinite(tabId) || String(tabId) === keepTabId) return;

    await chrome.tabs.remove(tabId);
    playCloseSound();
    await fetchOpenTabs();
    renderDuplicateReview();
    void renderDashboard();
    showToast('Closed duplicate tab');
    return;
  }

  const card = actionEl.closest('.mission-card');

  // ---- Free memory from all eligible inactive tabs ----
  if (action === 'free-memory-all') {
    await fetchOpenTabs();
    const result = sleepTabsOptimistically(getRealTabs());
    refreshSleepActionUi();
    refreshSystemMemoryAfterSleep();
    showToast(getSleepToast(result, 'inactive tab'));
    return;
  }

  // ---- Free memory from eligible inactive tabs in one domain group ----
  if (action === 'free-memory-domain') {
    const domainId = actionEl.dataset.domainId;
    const group    = domainGroups.find(g => {
      return getDomainCardId(g.domain) === domainId;
    });
    if (!group) return;

    const groupLabel = group.domain === '__landing-pages__' ? 'Homepages' : (group.label || friendlyDomain(group.domain));
    await fetchOpenTabs();
    const result = sleepTabsOptimistically(getCurrentTabsForGroup(group));
    refreshSleepActionUi(group);
    refreshSystemMemoryAfterSleep();
    showToast(getSleepToast(result, `${groupLabel} tab`));
    return;
  }

  // ---- Expand overflow chips ("+N more") ----
  if (action === 'expand-chips') {
    const overflowContainer = actionEl.parentElement.querySelector('.page-chips-overflow');
    if (overflowContainer) {
      overflowContainer.style.display = 'contents';
      actionEl.remove();
    }
    return;
  }

  // ---- Focus a specific tab ----
  if (action === 'focus-playing-tab') {
    try {
      await focusTabById(Number(actionEl.dataset.tabId));
    } catch {
      showToast('Could not switch to this tab');
    }
    return;
  }

  if (action === 'focus-tab') {
    const tabUrl = actionEl.dataset.tabUrl;
    if (tabUrl) await focusTab(tabUrl);
    return;
  }

  // ---- Close a single tab ----
  if (action === 'close-single-tab') {
    e.stopPropagation(); // don't trigger parent chip's focus-tab
    const tabUrl = actionEl.dataset.tabUrl;
    if (!tabUrl) return;

    // Close the tab in Chrome directly
    const allTabs = await chrome.tabs.query({});
    const match   = allTabs.find(t => t.url === tabUrl);
    if (match) await chrome.tabs.remove(match.id);
    await fetchOpenTabs();

    if (getTabSearchQuery()) {
      const chip = actionEl.closest('.page-chip');
      if (chip) {
        const rect = chip.getBoundingClientRect();
        shootConfetti(rect.left + rect.width / 2, rect.top + rect.height / 2);
      }
      playCloseSound();
      await renderStaticDashboard();
      showToast('Tab closed');
      return;
    }

    playCloseSound();

    // Animate the chip row out
    const chip = actionEl.closest('.page-chip');
    if (chip) {
      const rect = chip.getBoundingClientRect();
      shootConfetti(rect.left + rect.width / 2, rect.top + rect.height / 2);
      chip.style.transition = 'opacity 0.2s, transform 0.2s';
      chip.style.opacity    = '0';
      chip.style.transform  = 'scale(0.8)';
      setTimeout(() => {
        chip.remove();
        // If the card now has no tabs, remove it too
        const parentCard = document.querySelector('.mission-card:has(.mission-pages:empty)');
        if (parentCard) animateCardOut(parentCard);
        document.querySelectorAll('.mission-card').forEach(c => {
          if (c.querySelectorAll('.page-chip[data-action="focus-tab"]').length === 0) {
            animateCardOut(c);
          }
        });
      }, 200);
    }

    // Update footer
    const statTabs = document.getElementById('statTabs');
    if (statTabs) statTabs.textContent = openTabs.length;

    showToast('Tab closed');
    return;
  }

  // ---- Save a single tab for later (then close it) ----
  if (action === 'defer-single-tab') {
    e.stopPropagation();
    const tabUrl   = actionEl.dataset.tabUrl;
    const tabTitle = actionEl.dataset.tabTitle || tabUrl;
    if (!tabUrl) return;

    // Save to chrome.storage.local
    try {
      await saveTabForLater({ url: tabUrl, title: tabTitle });
    } catch (err) {
      console.error('[tab-out] Failed to save tab:', err);
      showToast('Failed to save tab');
      return;
    }

    // Close the tab in Chrome
    const allTabs = await chrome.tabs.query({});
    const match   = allTabs.find(t => t.url === tabUrl);
    if (match) await chrome.tabs.remove(match.id);
    await fetchOpenTabs();

    if (getTabSearchQuery()) {
      await renderStaticDashboard();
      showToast('Saved for later');
      return;
    }

    // Animate chip out
    const chip = actionEl.closest('.page-chip');
    if (chip) {
      chip.style.transition = 'opacity 0.2s, transform 0.2s';
      chip.style.opacity    = '0';
      chip.style.transform  = 'scale(0.8)';
      setTimeout(() => chip.remove(), 200);
    }

    showToast('Saved for later');
    await renderDeferredColumn();
    return;
  }

  // ---- Check off a saved tab (moves it to archive) ----
  if (action === 'check-deferred') {
    const id = actionEl.dataset.deferredId;
    if (!id) return;

    await checkOffSavedTab(id);

    // Animate: strikethrough first, then slide out
    const item = actionEl.closest('.deferred-item');
    if (item) {
      item.classList.add('checked');
      setTimeout(() => {
        item.classList.add('removing');
        setTimeout(() => {
          item.remove();
          renderDeferredColumn(); // refresh counts and archive
        }, 300);
      }, 800);
    }
    return;
  }

  // ---- Dismiss a saved tab (removes it entirely) ----
  if (action === 'dismiss-deferred') {
    const id = actionEl.dataset.deferredId;
    if (!id) return;

    await dismissSavedTab(id);

    const item = actionEl.closest('.deferred-item');
    if (item) {
      item.classList.add('removing');
      setTimeout(() => {
        item.remove();
        renderDeferredColumn();
      }, 300);
    }
    return;
  }

  // ---- Close duplicates, keep one copy ----
  if (action === 'dedup-keep-one') {
    const urlsEncoded = actionEl.dataset.dupeUrls || '';
    const urls = urlsEncoded.split(',').map(u => decodeURIComponent(u)).filter(Boolean);
    if (urls.length === 0) return;

    await closeDuplicateTabs(urls, true);
    playCloseSound();

    // Hide the dedup button
    actionEl.style.transition = 'opacity 0.2s';
    actionEl.style.opacity    = '0';
    setTimeout(() => actionEl.remove(), 200);

    // Remove dupe badges from the card
    if (card) {
      card.querySelectorAll('.chip-dupe-badge').forEach(b => {
        b.style.transition = 'opacity 0.2s';
        b.style.opacity    = '0';
        setTimeout(() => b.remove(), 200);
      });
      card.querySelectorAll('.open-tabs-badge').forEach(badge => {
        if (badge.textContent.includes('duplicate')) {
          badge.style.transition = 'opacity 0.2s';
          badge.style.opacity    = '0';
          setTimeout(() => badge.remove(), 200);
        }
      });
      card.classList.remove('has-amber-bar');
      card.classList.add('has-neutral-bar');
    }

    showToast('Closed duplicates, kept one copy each');
    return;
  }

});

// ---- Archive toggle — expand/collapse the archive section ----
document.addEventListener('click', (e) => {
  const toggle = e.target.closest('#archiveToggle');
  if (!toggle) return;

  toggle.classList.toggle('open');
  const body = document.getElementById('archiveBody');
  if (body) {
    body.style.display = body.style.display === 'none' ? 'block' : 'none';
  }
});

// ---- Archive search — filter archived items as user types ----
document.addEventListener('input', async (e) => {
  if (e.target.id !== 'archiveSearch') return;

  const q = e.target.value.trim().toLowerCase();
  const archiveList = document.getElementById('archiveList');
  if (!archiveList) return;

  try {
    const { archived } = await getSavedTabs();

    if (q.length < 2) {
      // Show all archived items
      archiveList.innerHTML = archived.map(item => renderArchiveItem(item)).join('');
      return;
    }

    // Filter by title or URL containing the query string
    const results = archived.filter(item =>
      (item.title || '').toLowerCase().includes(q) ||
      (item.url  || '').toLowerCase().includes(q)
    );

    archiveList.innerHTML = results.map(item => renderArchiveItem(item)).join('')
      || '<div style="font-size:12px;color:var(--muted);padding:8px 0">No results</div>';
  } catch (err) {
    console.warn('[tab-out] Archive search failed:', err);
  }
});


/* ----------------------------------------------------------------
   INITIALIZE
   ---------------------------------------------------------------- */
watchPlayingTabs();
renderDashboard();
