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
let tabQuerySequence = 0;
let lastAppliedQuery = 0;
// Groups reference the current tab objects. Only Needs Review takes a separate snapshot.
let domainGroups = [];
let activeFilter = 'open';
let savedTabs = { active: [], archived: [] };
const cardSlots = new Map();
const expandedDomains = new Set();
const FREED_FEEDBACK_MS = 6000;
const REVIEW_INACTIVE_MS = 7 * 24 * 60 * 60 * 1000;
const REVIEW_SNOOZE_MS = 30 * 24 * 60 * 60 * 1000;
const optimisticSleepUrls = new Map();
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
  for (const tab of openTabs) {
    tab.freedByTabOut = tab.discarded && hasFreedFeedback(tab.id, now);
  }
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

  for (const tabId of optimisticSleepUrls.keys()) {
    if (!tabIds.has(tabId)) optimisticSleepUrls.delete(tabId);
  }

  for (const tabId of freedFeedbackUntilByTabId.keys()) {
    if (!tabIds.has(tabId)) freedFeedbackUntilByTabId.delete(tabId);
  }

  pruneExpiredFreedFeedback(now);

  for (const tab of chromeTabs) {
    if (tab.id == null) continue;

    const expectedUrl = optimisticSleepUrls.get(tab.id);
    if (tab.active || (expectedUrl && !matchesCurrentUrl(tab, expectedUrl))) {
      optimisticSleepUrls.delete(tab.id);
      freedFeedbackUntilByTabId.delete(tab.id);
    } else if (tab.discarded) {
      optimisticSleepUrls.delete(tab.id);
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
 * Rebuild the groups and counts from one Chrome snapshot. Returns whether
 * the rows changed, so sleep actions can update just the status indicators.
 */
async function fetchOpenTabs() {
  const request = ++tabQuerySequence;
  let tabs;
  try {
    tabs = await chrome.tabs.query({});
  } catch {
    tabs = [];
  }
  // Consecutive cleanup actions can finish out of order.
  if (request < lastAppliedQuery) return false;
  lastAppliedQuery = request;
  const previous = openTabs;
  const now = Date.now();
  const newtabUrl = chrome.runtime.getURL('index.html');
  reconcileSleepTracking(tabs, now);
  const windows = new Map();
  openTabs = tabs.map(tab => {
    if (!windows.has(tab.windowId)) windows.set(tab.windowId, windows.size + 1);
    const discarded = Boolean(tab.discarded || optimisticSleepUrls.has(tab.id));
    return {
      ...tab,
      windowNumber: windows.get(tab.windowId),
      host: getTabHost(tab.url),
      discarded,
      freedByTabOut: discarded && hasFreedFeedback(tab.id, now),
      isTabOut: tab.url === newtabUrl || tab.url === 'chrome://newtab/',
    };
  });
  scheduleFreedFeedbackCleanup();
  const realTabs = getRealTabs();
  domainGroups = groupTabs(realTabs);
  // Pin each domain to its first position for the lifetime of this dashboard.
  for (const { domain } of domainGroups) {
    if (!cardSlots.has(domain)) cardSlots.set(domain, cardSlots.size);
  }
  return previous.length !== openTabs.length || openTabs.some((tab, i) =>
    tab.id !== previous[i].id || tab.url !== previous[i].url || tab.title !== previous[i].title);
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

function matchesCurrentUrl(tab, url) {
  return tab?.url === url && (!tab.pendingUrl || tab.pendingUrl === url);
}

// Validate the keep and close targets together, inside the lock shared by Tab Out pages.
async function closeDuplicates(urls, selection = null) {
  const displayed = new Map(openTabs.map(tab => [tab.id, tab.url]));
  const close = async () => {
    const tabs = await chrome.tabs.query({});
    const toClose = [];
    for (const url of urls) {
      const copies = tabs.filter(tab => displayed.get(tab.id) === url && matchesCurrentUrl(tab, url));
      if (copies.length < 2) continue;
      if (selection) {
        const { keepId, closeId } = selection;
        if (duplicateReviewKeepTabIds.get(url) !== keepId || keepId === closeId) continue;
        if (copies.some(tab => tab.id === keepId) && copies.some(tab => tab.id === closeId)) {
          toClose.push(closeId);
        }
      } else {
        const keep = copies.find(tab => tab.active) || copies[0];
        for (const tab of copies) {
          if (tab.id !== keep.id) toClose.push(tab.id);
        }
      }
    }
    if (!toClose.length) return false;
    await chrome.tabs.remove(selection ? toClose[0] : toClose);
    return true;
  };

  let message;
  try {
    const closed = await (navigator.locks ? navigator.locks.request('tab-out-dedup', close) : close());
    if (closed) {
      playCloseSound();
      message = selection ? 'Closed duplicate tab' : 'Closed duplicates, kept one copy each';
    } else {
      message = 'Tabs changed. No duplicates closed.';
    }
  } catch {
    message = 'Could not close duplicate tabs';
  }
  await fetchOpenTabs();
  renderOpenTabsView();
  if (!document.getElementById('duplicateReviewModal').hidden) renderDuplicateReview();
  showToast(message);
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

function tabLocation(tab) {
  const position = Number.isInteger(tab.index) ? ` · Tab ${tab.index + 1}` : '';
  return `Window ${tab.windowNumber}${position}${tab.active ? ' · Active' : ''}`;
}

function setReviewBackgroundInert(inert) {
  document.querySelector('.container').inert = inert;
  document.getElementById('reviewUndoToast').inert = inert;
}

function closeDuplicateReview() {
  const modal = document.getElementById('duplicateReviewModal');
  const body = document.getElementById('duplicateReviewBody');
  if (modal) modal.hidden = true;
  if (body) body.textContent = '';
  document.documentElement.classList.remove('duplicate-review-open');
  duplicateReviewKeepTabIds.clear();
  setReviewBackgroundInert(false);
  const trigger = document.querySelector('[data-action="dedup-all-keep-one"]');
  (trigger || document.querySelector('[data-filter="duplicates"]')).focus({ preventScroll: true });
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
  const focusedTab = document.activeElement?.dataset.tabId;
  body.innerHTML = `
    <p class="duplicate-review-summary"><strong>${duplicateCount} extra tab${duplicateCount !== 1 ? 's' : ''} to review</strong><span>Choose one tab to keep in each group, then close the extras yourself.</span></p>
    <div class="duplicate-review-groups">
      ${groups.map(group => {
        const previousKeepId = duplicateReviewKeepTabIds.get(group.url);
        const keepTab = group.tabs.find(tab => tab.id === previousKeepId)
          || group.tabs.find(tab => tab.active)
          || group.tabs[0];
        duplicateReviewKeepTabIds.set(group.url, keepTab.id);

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
                const isKeep = tab.id === keepTab.id;
                const tabTitle = cleanTitle(smartTitle(tab.title, tab.url));
                const safeTabId = escapeHtml(tab.id);
                const safeUrl = escapeHtml(encodeURIComponent(group.url));
                return `
                  <div class="duplicate-review-tab ${isKeep ? 'is-keep' : ''}">
                    <div class="duplicate-review-tab-copy">
                      <strong>${escapeHtml(tabTitle)}</strong>
                      <span>${tabLocation(tab)}</span>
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
  setReviewBackgroundInert(true);
  const keep = focusedTab && body.querySelector(`[data-action="keep-duplicate-tab"][data-tab-id="${focusedTab}"]`);
  (keep || modal.querySelector('.duplicate-review-close')).focus({ preventScroll: true });
}

async function openDuplicateReview() {
  if (await fetchOpenTabs()) renderOpenTabsView();
  if (activeFilter !== 'duplicates' || getTabSearchQuery()) return;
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
    (!tab.pendingUrl || tab.pendingUrl === tab.url) &&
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
  if (!matchesCurrentUrl(current, candidate.url)) throw new Error('This tab has navigated elsewhere. Refresh Tab Out before reviewing it.');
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

async function discardTabsInBackground(candidates) {
  let changed = false;
  for (const { id, url } of candidates) {
    // A later item in the queue may have changed while Chrome discarded earlier tabs.
    const live = await getLiveTab(id, url);
    if (!canFreeMemoryFromTab(live) || optimisticSleepUrls.get(id) !== url) {
      if (optimisticSleepUrls.get(id) === url) {
        optimisticSleepUrls.delete(id);
        freedFeedbackUntilByTabId.delete(id);
      }
      changed = true;
      continue;
    }
    try {
      const sleeping = await chrome.tabs.discard(id);
      // Chrome can replace the tab during discard. Follow only the exact
      // replacement it returned, never another open copy of the same URL.
      if (sleeping?.id != null && sleeping.id !== id) {
        changed = true;
        if (!sleeping.discarded || !matchesCurrentUrl(sleeping, url)) continue;
        const until = freedFeedbackUntilByTabId.get(id);
        if (until) freedFeedbackUntilByTabId.set(sleeping.id, until);
        const candidate = findReviewTab(id);
        if (candidate?.url === url) candidate.id = sleeping.id;
      }
    } catch (err) {
      console.warn('[tab-out] Could not discard tab:', id, err);
    }
  }
  if (changed) {
    await fetchOpenTabs();
    renderOpenTabsView();
  }
}

function sleepTabsOptimistically(tabs) {
  const candidates = getFreeMemoryCandidates(tabs);
  const feedbackUntil = Date.now() + FREED_FEEDBACK_MS;

  for (const tab of candidates) {
    optimisticSleepUrls.set(tab.id, tab.url);
    freedFeedbackUntilByTabId.set(tab.id, feedbackUntil);
    tab.discarded = true;
    tab.freedByTabOut = true;
  }

  scheduleFreedFeedbackCleanup();
  void discardTabsInBackground(candidates);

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
  if (await fetchOpenTabs()) renderOpenTabsView();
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

/** Save the browser's original title so archive searches can match terms omitted from the chip. */
async function saveTabForLater(tab) {
  return updateSavedTabs(deferred => {
    const existing = deferred.find(item => item.url === tab.url && !item.completed && !item.dismissed);
    if (existing) return { item: existing, created: false };
    const item = {
      id:        crypto.randomUUID(),
      url:       tab.url,
      title:     tab.title || tab.url,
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

function renderEmptyState() {
  return `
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

function initializeMast() {
  const platform = navigator.userAgentData?.platform || navigator.platform;
  const isMac = /Mac|iPhone|iPad/i.test(platform);
  document.querySelector('.tab-search-shortcut').textContent = isMac ? '⌘ K' : 'Ctrl K';
  document.getElementById('tabSearch').setAttribute('aria-keyshortcuts', isMac ? 'Meta+K' : 'Control+K');

  const date = document.getElementById('dateDisplay');
  let timer;
  function updateGreetingAndDate() {
    const now = new Date();
    const hour = now.getHours();
    const [greeting, nextHour] = hour < 12 ? ['Good morning', 12]
      : hour < 17 ? ['Good afternoon', 17] : ['Good evening', 24];
    document.getElementById('greeting').textContent = greeting;
    date.textContent = now.toLocaleDateString('en-US', { dateStyle: 'full' });
    date.dateTime = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
      .map(part => String(part).padStart(2, '0')).join('-');

    const next = new Date(now);
    next.setHours(nextHour, 0, 0, 0);
    clearTimeout(timer);
    timer = setTimeout(updateGreetingAndDate, next - now);
  }
  updateGreetingAndDate();
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) updateGreetingAndDate();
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


function renderFreeMemoryButton(tabs, action, label, attrs = '') {
  const count = getFreeMemoryCandidates(tabs).length;
  if (count === 0) return '';

  const noun = count === 1 ? 'tab' : 'tabs';
  const description = label(count, noun);
  return `
    <button class="action-btn free-memory" data-action="${action}" ${attrs} aria-label="${description}" title="${description}">
      ${ICONS.sleep}
      Sleep ${count}${action === 'free-memory-all' ? `<span class="visually-hidden"> inactive</span> ${noun}` : ''}
    </button>`;
}

function getDomainCardId(domain) {
  return 'domain-' + encodeURIComponent(domain);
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

function renderNeedsReviewMount({ hidden = activeFilter !== 'open' || Boolean(getTabSearchQuery()) } = {}) {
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
  return openTabs.filter(tab => tab.host);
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
  if (mb >= 1024) return `${Number((mb / 1024).toFixed(1))} GB`;
  return `${Math.round(mb)} MB`;
}

function renderSystemMemoryStat(label, value) {
  return `
    <span class="system-memory-stat">
      <span class="system-memory-label">${escapeHtml(label)}</span>
      <b class="system-memory-value">${escapeHtml(value)}</b>
    </span>`;
}

async function renderSystemMemoryPanel({ silent = false } = {}) {
  const meter = document.getElementById('systemMemoryMeter');
  const statsEl = document.getElementById('systemMemoryStats');
  const usageEl = document.getElementById('systemMemoryUsage');
  if (!meter || !statsEl || !usageEl) return;

  const snapshot = normalizeSystemMemoryInfo(await getSystemMemoryInfo());
  if (!snapshot) {
    if (silent) return;
    const message = hasSystemMemoryApi()
      ? 'Could not read system memory snapshot.'
      : 'chrome.system.memory is unavailable in this context.';
    meter.hidden = true;
    meter.removeAttribute('aria-valuenow');
    usageEl.textContent = '';
    statsEl.innerHTML = `<div class="system-memory-status">${escapeHtml(message)}</div>`;
    return;
  }

  const percent = snapshot.usedPercent.toFixed(1);
  usageEl.textContent = `${percent}% used`;
  meter.setAttribute('aria-valuenow', percent);
  meter.style.setProperty('--used', `${percent}%`);
  meter.hidden = false;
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

function renderTabChip(tab, groupDomain, urlCounts = {}, { showDomain = false, filtered = false } = {}) {
  const label = cleanTitle(smartTitle(stripTitleNoise(tab.title || ''), tab.url), groupDomain) || tab.url;
  const port = tab.host === 'localhost' ? new URL(tab.url).port : '';
  const count = urlCounts[tab.url] || 1;
  const classes = [
    'page-chip',
    'clickable',
    count > 1 ? 'chip-has-dupes' : '',
    tab.active ? 'is-active-tab' : '',
    tab.discarded && tab.freedByTabOut ? 'is-freed-tab' : '',
    tab.discarded ? 'is-sleeping-tab' : '',
  ].filter(Boolean).join(' ');
  const faviconUrl = localFaviconUrl(tab.url);
  const copy = (filtered || showDomain) && count > 1;
  const metadata = [showDomain && friendlyDomain(tab.host), copy && tabLocation(tab)].filter(Boolean);
  const tooltip = [tab.title !== tab.url && tab.title, tab.url];
  if (copy) tooltip.push(tabLocation(tab));
  const safeUrl = escapeHtml(tab.url);
  const safeTitle = escapeHtml(label);

  return `<div class="${classes}" data-action="focus-tab" data-tab-id="${escapeHtml(tab.id)}" data-tab-url="${safeUrl}" title="${escapeHtml(tooltip.filter(Boolean).join('\n'))}">
    <button class="chip-target" type="button">
      <span class="chip-state-stack">
        ${faviconUrl ? `<img class="chip-favicon" src="${escapeHtml(faviconUrl)}" alt="">` : ICONS.tabs}
        ${renderTabStateBar(tab)}
      </span>
      <span class="chip-title-block">
        <span class="chip-text">${port ? `<small>${port}</small> ` : ''}${safeTitle}</span>
        ${metadata.length ? `<span class="chip-domain">${escapeHtml(metadata.join(' · '))}</span>` : ''}
      </span>
      ${count > 1 && !copy ? `<span class="chip-dupe-badge">(${count}x)</span>` : ''}
    </button>
    <div class="chip-actions">
      <button class="chip-action chip-save" data-action="defer-single-tab" data-tab-url="${safeUrl}" title="Save for later and close" aria-label="Save and close ${safeTitle}">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M17.593 3.322c1.1.128 1.907 1.077 1.907 2.185V21L12 17.25 4.5 21V5.507c0-1.108.806-2.057 1.907-2.185a48.507 48.507 0 0 1 11.186 0Z" /></svg>
      </button>
      <button class="chip-action chip-close" data-action="close-single-tab" data-tab-url="${safeUrl}" title="Close this tab" aria-label="Close ${safeTitle}">${ICONS.close}</button>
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

function getTabSearchResults(query, tabs) {
  const terms = getTabSearchTerms(query);
  if (terms.length === 0) return [];
  return tabs.filter(tab => {
    const searchableText = getTabSearchText(tab);
    return terms.every(term => searchableText.includes(term));
  });
}

function renderTabSearchResults(query, tabs) {
  const matchingTabs = getTabSearchResults(query, tabs);
  if (matchingTabs.length === 0) {
    return `<div class="tab-search-empty">No tabs match “${escapeHtml(query)}”</div>`;
  }

  const urlCounts = {};
  for (const tab of matchingTabs) urlCounts[tab.url] = (urlCounts[tab.url] || 0) + 1;
  const chips = matchingTabs.map(tab => renderTabChip(
    tab,
    tab.host,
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

function getTabViews() {
  const open = getRealTabs();
  const duplicates = getDuplicateTabGroups(open);
  return {
    open,
    sleeping: open.filter(tab => tab.discarded),
    duplicates: duplicates.flatMap(group => group.tabs),
    extraCopies: duplicates.reduce((total, group) => total + group.tabs.length - 1, 0),
    saved: savedTabs.active,
  };
}

function columnCount() {
  return Number(getComputedStyle(document.documentElement).getPropertyValue('--columns')) || 1;
}

function makeColumns(container) {
  const columns = Array.from({ length: columnCount() }, () => {
    const el = document.createElement('div');
    el.className = 'tab-column';
    return el;
  });
  container.replaceChildren(...columns);
  return columns;
}

function renderDomainCards(container, tabs) {
  const filtered = activeFilter !== 'open';
  const included = filtered ? new Set(tabs) : null;
  const groups = filtered
    ? domainGroups.map(group => ({ ...group, tabs: group.tabs.filter(tab => included.has(tab)) }))
      .filter(group => group.tabs.length)
    : [...domainGroups].sort((a, b) => cardSlots.get(a.domain) - cardSlots.get(b.domain));

  // Reuse unaffected cards. Only rebuild columns on a view or breakpoint change.
  const reuse = !filtered && container.dataset.layout === 'open' && container.children.length === columnCount();
  const columns = reuse ? [...container.children] : makeColumns(container);
  container.dataset.layout = activeFilter;
  const cards = new Map([...container.querySelectorAll('.domain-card')].map(card => [card.dataset.domainId, card]));
  const template = document.createElement('template');
  const previousCards = new Map();
  groups.forEach((group, index) => {
    const key = getDomainCardId(group.domain);
    const slot = filtered ? index : cardSlots.get(group.domain);
    const column = columns[slot % columns.length];
    const html = renderDomainCard(group, !filtered && expandedDomains.has(key), filtered);
    const card = cards.get(key);
    template.innerHTML = html;
    const next = template.content.firstElementChild;
    if (!card) {
      // Undo may restore a domain between two cards that are still visible.
      const previous = previousCards.get(column);
      column.insertBefore(next, previous ? previous.nextSibling : column.firstChild);
      previousCards.set(column, next);
      return;
    }
    previousCards.set(column, card);
    cards.delete(key);
    if (!card.isEqualNode(next)) {
      card.className = next.className;
      card.replaceChildren(...next.childNodes);
    }
  });
  for (const card of cards.values()) card.remove();
}

function renderOpenTabsView() {
  const views = getTabViews();
  const query = getTabSearchQuery();
  const saved = activeFilter === 'saved';
  const filtered = activeFilter !== 'open' || Boolean(query);
  document.body.toggleAttribute('data-filtered', filtered);
  document.getElementById('openTabsSection').style.display = saved ? 'none' : 'block';
  document.getElementById('deferredColumn').hidden = !saved;
  renderOpenTabsSectionCount(views);
  renderNeedsReviewMount({ hidden: filtered });
  if (saved) {
    renderSavedView();
    return;
  }

  const container = document.getElementById('openTabsMissions');
  const tabs = views[activeFilter];
  container.classList.toggle('search-active', Boolean(query));
  if (query || !tabs.length) {
    delete container.dataset.layout;
    if (query) container.innerHTML = renderTabSearchResults(query, tabs);
    else if (activeFilter === 'open') container.innerHTML = renderEmptyState();
    else container.innerHTML = `<div class="filter-empty">No ${activeFilter === 'sleeping' ? 'sleeping' : 'duplicate'} tabs.</div>`;
    return;
  }
  renderDomainCards(container, tabs);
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

function renderOpenTabsSectionCount(views = getTabViews()) {
  for (const button of document.querySelectorAll('[data-filter]')) {
    const filter = button.dataset.filter;
    button.setAttribute('aria-pressed', String(filter === activeFilter));
    button.querySelector('.num').textContent = views[filter].length;
  }
  const actions = document.getElementById('openTabsSectionCount');
  actions.replaceChildren();
  if (getTabSearchQuery()) return;

  if (activeFilter === 'open') {
    const sleep = renderFreeMemoryButton(views.open, 'free-memory-all', (count, noun) => `Sleep ${count} inactive ${noun}`);
    const count = domainGroups.length;
    actions.innerHTML = `<span class="group-summary">${count} group${count === 1 ? '' : 's'}</span>${sleep}`;
  } else if (activeFilter === 'duplicates' && views.extraCopies) {
    const count = views.extraCopies;
    actions.innerHTML = `<button class="action-btn primary" data-action="dedup-all-keep-one">Review ${count} extra tab${count === 1 ? '' : 's'}</button>`;
  }
}

function updateDomainFreeMemoryButton(group) {
  const stableId = getDomainCardId(group.domain);
  const card = document.querySelector(`.mission-card[data-domain-id="${stableId}"]`);
  const actions = card && card.querySelector('.actions');
  if (!actions) return;

  const nextHtml = renderFreeMemoryButton(
    group.tabs,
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

function refreshSleepActionUi(membershipChanged) {
  if (membershipChanged || activeFilter !== 'open' || getTabSearchQuery()) {
    renderOpenTabsView();
    return;
  }
  updateVisibleTabStates();
  renderOpenTabsSectionCount();
  domainGroups.forEach(updateDomainFreeMemoryButton);
}

function getSleepToast(result, label) {
  if (result.slept > 0) {
    return `Put ${result.slept} ${label}${result.slept !== 1 ? 's' : ''} to sleep`;
  }

  return `No ${label}${label.endsWith('tab') ? 's' : ''} to sleep`;
}

function buildOverflowChips(hiddenTabs, groupDomain, urlCounts, expanded) {
  const hiddenChips = hiddenTabs.map(tab => renderTabChip(tab, groupDomain, urlCounts)).join('');
  return `
    <div class="page-chips-overflow">${hiddenChips}</div>
    <button class="page-chip page-chip-overflow clickable" data-action="${expanded ? 'collapse' : 'expand'}-chips" aria-expanded="${expanded}" type="button">
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
      <span class="chip-text">${expanded ? 'Show less' : `Show ${hiddenTabs.length} more`}</span>
    </button>`;
}


/* ----------------------------------------------------------------
   DOMAIN CARD RENDERER
   ---------------------------------------------------------------- */

/**
 * renderDomainCard(group, expanded, filtered)
 *
 * Builds the HTML for one domain group card.
 * group = { domain: string, tabs: [{ url, title, id, windowId, active }] }
 */
function renderDomainCard(group, expanded = false, filtered = false) {
  const { tabs, domain } = group;
  const label = escapeHtml(domain === '__landing-pages__' ? 'Homepages' : group.label || friendlyDomain(domain));
  const stableId = getDomainCardId(domain);

  // The default view groups exact URLs. Filtered views act on individual tabs.
  const urlCounts = Object.create(null);
  const rows = [];
  for (const tab of tabs) {
    urlCounts[tab.url] = (urlCounts[tab.url] || 0) + 1;
    if (filtered || urlCounts[tab.url] === 1) rows.push(tab);
  }
  const dupeUrls = Object.keys(urlCounts).filter(url => urlCounts[url] > 1);
  const limit = filtered ? rows.length : 6;
  const pageChips = rows.slice(0, limit).map(tab => renderTabChip(tab, domain, urlCounts, { filtered })).join('');
  const overflow = rows.length > limit ? buildOverflowChips(rows.slice(limit), domain, urlCounts, expanded) : '';

  let actions = '';
  if (!filtered) {
    const sleep = renderFreeMemoryButton(
      tabs,
      'free-memory-domain',
      (count, noun) => `Sleep ${count} ${noun}`,
      `data-domain-id="${stableId}"`
    );
    let dedup = '';
    if (dupeUrls.length) {
      const extras = tabs.length - rows.length;
      const hint = `Close ${extras} duplicate tab${extras === 1 ? '' : 's'} in ${label}, keeping one copy per URL`;
      dedup = `<button class="action-btn deduplicate" data-action="dedup-keep-one" data-dupe-urls="${dupeUrls.map(encodeURIComponent).join(',')}" title="${hint}" aria-label="${hint}">
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <rect x="8" y="8" width="14" height="14" rx="2"/><path d="M4 16a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2m-3.5 8.5 5 5m0-5-5 5"/>
        </svg>${extras}
      </button>`;
    }
    actions = `<div class="actions">${dedup}${sleep}</div>`;
  }

  return `
    <div class="mission-card domain-card ${dupeUrls.length ? 'has-amber-bar' : 'has-neutral-bar'}" data-domain-id="${stableId}"${filtered ? ' data-filtered' : ''}${expanded ? ' data-expanded' : ''}>
      <div class="mission-content">
        <div class="mission-top">
          <span class="mission-name" title="${label}">${label}</span>
          <span class="open-tabs-badge"><span class="mission-page-count">${tabs.length}</span><span class="visually-hidden"> tab${tabs.length === 1 ? '' : 's'} open</span></span>
          ${actions}
        </div>
        <div class="mission-pages">${pageChips}${overflow}</div>
      </div>
    </div>`;
}


async function renderDeferredColumn() {
  try {
    savedTabs = await getSavedTabs();
  } catch (err) {
    console.warn('[tab-out] Could not load saved tabs:', err);
    savedTabs = { active: [], archived: [], error: true };
  }
  document.querySelector('[data-filter="saved"] .num').textContent = savedTabs.active.length;
  if (activeFilter === 'saved') renderSavedView();
}

function renderSavedView() {
  const list = document.getElementById('deferredList');
  const empty = document.getElementById('deferredEmpty');
  const query = getTabSearchQuery();
  const items = query ? getTabSearchResults(query, savedTabs.active) : savedTabs.active;
  list.hidden = items.length === 0;
  empty.hidden = !list.hidden;
  if (list.hidden) {
    list.replaceChildren();
    empty.textContent = savedTabs.error ? 'Could not load saved tabs.'
      : query ? 'No saved tabs match your search.' : 'No saved tabs.';
  } else {
    const columns = makeColumns(list);
    const groups = groupTabs(items.map(item => ({ ...item, host: getTabHost(item.url) || 'other' })));
    groups.forEach((group, i) => {
      const name = group.domain === '__landing-pages__' ? 'Homepages' : group.label || friendlyDomain(group.domain);
      columns[i % columns.length].insertAdjacentHTML('beforeend', `
        <section class="mission-card saved-card">
          <div class="mission-top">
            <h2 class="mission-name">${escapeHtml(name)}</h2>
            <span class="open-tabs-badge">${group.tabs.length}</span>
          </div>
          ${group.tabs.map(renderDeferredItem).join('')}
        </section>`);
    });
  }

  const archive = document.getElementById('deferredArchive');
  archive.style.display = savedTabs.archived.length && !query ? 'block' : 'none';
  document.getElementById('archiveCount').textContent = `(${savedTabs.archived.length})`;
  if (!query) renderArchiveList();
}

function renderArchiveList() {
  if (!document.getElementById('archiveToggle').classList.contains('open')) return;
  const query = document.getElementById('archiveSearch').value.trim();
  const items = query ? getTabSearchResults(query, savedTabs.archived) : savedTabs.archived;
  document.getElementById('archiveList').innerHTML = items.map(renderArchiveItem).join('')
    || '<div class="deferred-empty">No results</div>';
}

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
      <input type="checkbox" class="deferred-checkbox" aria-label="Archive ${escapeHtml(item.title || item.url)}" data-action="check-deferred" data-deferred-id="${escapeHtml(item.id)}">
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

/** Fetch open tabs, group them by domain, and render the dashboard sections. */
async function renderStaticDashboard() {
  await Promise.all([fetchOpenTabs(), loadReviewSnoozes()]);
  renderOpenTabsView();
  checkTabOutDupes();
  await Promise.all([renderSystemMemoryPanel(), renderDeferredColumn()]);
}

function groupTabs(realTabs) {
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

  const groupMap    = Object.create(null);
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

      const hostname = tab.host;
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
  return Object.values(groupMap).sort((a, b) => {
    const aIsLanding = a.domain === '__landing-pages__';
    const bIsLanding = b.domain === '__landing-pages__';
    if (aIsLanding !== bIsLanding) return aIsLanding ? -1 : 1;

    const aIsPriority = isLandingDomain(a.domain);
    const bIsPriority = isLandingDomain(b.domain);
    if (aIsPriority !== bIsPriority) return aIsPriority ? -1 : 1;

    return b.tabs.length - a.tabs.length;
  });
}

/* ----------------------------------------------------------------
   EVENT HANDLERS — using event delegation

   One listener on document handles ALL button clicks.
   Think of it as one security guard watching the whole building
   instead of one per door.
   ---------------------------------------------------------------- */

let scrollBeforeSearch = null;

function updateSearch() {
  const searching = Boolean(getTabSearchQuery());
  if (searching && scrollBeforeSearch === null) scrollBeforeSearch = window.scrollY;
  renderOpenTabsView();
  const top = searching ? 0 : scrollBeforeSearch;
  if (top !== null && top !== window.scrollY) window.scrollTo(0, top);
  if (!searching) scrollBeforeSearch = null;
}

function clearSearch() {
  const input = document.getElementById('tabSearch');
  input.value = '';
  updateSearch();
  input.focus({ preventScroll: true });
}

function selectFilter(filter) {
  if (activeFilter === filter) return;
  activeFilter = filter;
  const search = document.getElementById('tabSearch');
  const scope = filter === 'duplicates' ? 'duplicate' : filter;
  search.setAttribute('aria-label', `Search ${scope} tabs`);
  search.placeholder = filter === 'saved' ? 'Search saved tabs' : 'Title or URL';
  scrollBeforeSearch = getTabSearchQuery() ? 0 : null;
  renderOpenTabsView();
  // Another dashboard may have saved or archived a page since our last read.
  if (filter === 'saved') void renderDeferredColumn();
  if (window.scrollY) window.scrollTo(0, 0);
}

function initializeLayout() {
  const actions = document.getElementById('openTabsSectionCount');
  let count;
  function resize() {
    const next = columnCount();
    if (count === next) return;
    const target = document.querySelector(next === 1 ? '.mast' : '.tab-tools');
    target.append(actions);
    if (count) renderOpenTabsView();
    count = next;
  }
  resize();
  window.addEventListener('resize', resize);
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(([entry]) => {
      document.documentElement.style.setProperty('--head-height', `${Math.ceil(entry.contentRect.height)}px`);
    }).observe(document.querySelector('header'));
  }
}

document.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  if (!document.getElementById('duplicateReviewModal').hidden) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeDuplicateReview();
    }
    return;
  }
  const input = document.getElementById('tabSearch');
  if (e.key === 'Escape' && e.target === input && input.value) {
    e.preventDefault();
    clearSearch();
    return;
  }
  if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'k') return;
  if (e.target.matches?.('input, textarea, select, [contenteditable="true"]')) return;
  e.preventDefault();
  input.focus({ preventScroll: true });
});

document.addEventListener('mousedown', (e) => {
  if (!e.target.closest?.('[data-action="focus-tab-search"]')) return;
  e.preventDefault();
  document.getElementById('tabSearch').focus({ preventScroll: true });
});

document.getElementById('tabSearch').addEventListener('input', updateSearch);
document.querySelector('.tab-filters').addEventListener('click', e => {
  const button = e.target.closest('[data-filter]');
  if (button) selectFilter(button.dataset.filter);
});

async function getLiveTab(tabId, url) {
  if (!Number.isInteger(tabId) || tabId < 0 || !url) return null;
  try {
    const tab = await chrome.tabs.get(tabId);
    // A navigation in progress can still report the old committed URL.
    return matchesCurrentUrl(tab, url) ? tab : null;
  } catch {
    return null;
  }
}

async function handleTabAction(action, chip) {
  const tabId = chip.dataset.tabId ? Number(chip.dataset.tabId) : NaN;
  const url = chip.dataset.tabUrl;
  const saving = action === 'defer-single-tab';
  const refreshWithToast = async message => {
    await fetchOpenTabs();
    renderOpenTabsView();
    if (saving) await renderDeferredColumn();
    showToast(message);
  };

  const tab = await getLiveTab(tabId, url);
  if (!tab) {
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

  if (saving) {
    try {
      await saveTabForLater(tab);
    } catch {
      showToast('Failed to save tab');
      return;
    }

    // The selected tab may have navigated while the saved-list write was pending.
    if (!await getLiveTab(tabId, url)) {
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
  const card = chip.closest('.domain-card');
  if (card && chip.animate) {
    const last = card.querySelector('.mission-page-count').textContent === '1';
    const target = last ? card : chip;
    const animation = target.animate(
      [{ opacity: 1, transform: 'scale(1)' }, { opacity: 0, transform: last ? 'scale(0.9)' : 'scale(0.8)' }],
      { duration: last ? 250 : 200, easing: 'ease' }
    );
    await animation.finished.catch(() => {});
  }
  await refreshWithToast(saving ? 'Saved for later' : 'Tab closed');
}

document.addEventListener('click', async (e) => {
  // Walk up the DOM to find the nearest element with data-action
  const actionEl = e.target.closest('[data-action]');
  if (!actionEl) return;

  const action = actionEl.dataset.action;

  // Grouped rows still focus by URL, but destructive actions always use an exact ID.
  const chip = actionEl.closest('.page-chip[data-tab-id]');
  if (chip && (action === 'close-single-tab' || action === 'defer-single-tab' ||
      (action === 'focus-tab' && chip.closest('.search-results-card, .domain-card[data-filtered]')))) {
    await handleTabAction(action, chip);
    return;
  }

  if (action === 'focus-tab-search') {
    document.getElementById('tabSearch')?.focus();
    return;
  }

  if (action === 'clear-tab-search') {
    clearSearch();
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
    duplicateReviewKeepTabIds.set(url, Number(actionEl.dataset.tabId));
    renderDuplicateReview();
    return;
  }

  if (action === 'close-duplicate-tab') {
    const url = decodeURIComponent(actionEl.dataset.duplicateUrl || '');
    const closeId = Number(actionEl.dataset.tabId);
    const keepId = duplicateReviewKeepTabIds.get(url);
    if (!url || !Number.isInteger(closeId) || !Number.isInteger(keepId) || closeId === keepId) return;
    await closeDuplicates([url], { keepId, closeId });
    return;
  }

  // ---- Free memory from all eligible inactive tabs ----
  if (['free-memory-all', 'free-memory-domain', 'dedup-keep-one'].includes(action) &&
      (activeFilter !== 'open' || getTabSearchQuery())) return;

  if (action === 'free-memory-all' || action === 'free-memory-domain') {
    const all = action === 'free-memory-all';
    const group = !all && domainGroups.find(g => getDomainCardId(g.domain) === actionEl.dataset.domainId);
    if (!all && !group) return;
    // Never expand the scope beyond the tabs counted by the clicked button.
    const candidates = getFreeMemoryCandidates(all ? getRealTabs() : group.tabs);
    const seen = new Map(candidates.map(tab => [tab.id, tab.url]));
    const membershipChanged = await fetchOpenTabs();
    const current = all ? getRealTabs() : domainGroups.find(g => g.domain === group.domain)?.tabs || [];
    const result = sleepTabsOptimistically(current.filter(tab => seen.get(tab.id) === tab.url));
    refreshSleepActionUi(membershipChanged);
    refreshSystemMemoryAfterSleep();
    const label = all ? 'inactive' : group.domain === '__landing-pages__' ? 'Homepages' : group.label || friendlyDomain(group.domain);
    showToast(getSleepToast(result, `${label} tab`));
    return;
  }

  if (action === 'expand-chips' || action === 'collapse-chips') {
    const card = actionEl.closest('.domain-card');
    const expanded = action === 'expand-chips';
    if (expanded) expandedDomains.add(card.dataset.domainId);
    else expandedDomains.delete(card.dataset.domainId);
    card.toggleAttribute('data-expanded', expanded);
    actionEl.setAttribute('aria-expanded', String(expanded));
    actionEl.dataset.action = expanded ? 'collapse-chips' : 'expand-chips';
    const count = card.querySelector('.page-chips-overflow').childElementCount;
    actionEl.querySelector('.chip-text').textContent = expanded ? 'Show less' : `Show ${count} more`;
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

    await closeDuplicates(urls);
  }
});

document.getElementById('archiveToggle').addEventListener('click', e => {
  const expanded = e.currentTarget.classList.toggle('open');
  e.currentTarget.setAttribute('aria-expanded', String(expanded));
  document.getElementById('archiveBody').style.display = expanded ? 'block' : 'none';
  if (expanded) renderArchiveList();
});

document.getElementById('archiveSearch').addEventListener('input', renderArchiveList);

/* ----------------------------------------------------------------
   INITIALIZE
   ---------------------------------------------------------------- */
initializeMast();
initializeLayout();
watchPlayingTabs();
renderStaticDashboard();
