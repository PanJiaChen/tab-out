'use strict';

const {
  closeDuplicateReview, setCloseUndo, setKeepUndo, renderCloseUndo, syncDuplicateReview, handleTabAction,
  handleCleanupClick
} = (() => {
  let closeUndo = null;
  let closeUndoTimer = null;
  const CLOSE_UNDO_MS = 10_000;
  const closingTabIds = new Set();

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
          const extra = copies.find(tab => tab.id === closeId);
          if (extra && copies.some(tab => tab.id === keepId)) {
            toClose.push(extra);
          }
        } else {
          const keep = copies.find(tab => tab.active) || copies[0];
          for (const tab of copies) {
            if (tab.id !== keep.id) toClose.push(tab);
          }
        }
      }
      if (!toClose.length) return false;
      await chrome.tabs.remove(selection ? toClose[0].id : toClose.map(tab => tab.id));
      setCloseUndo(toClose, toClose.length === 1 ? 'Duplicate closed' : `${toClose.length} duplicates closed`);
      return true;
    };

    try {
      const closed = await (navigator.locks ? navigator.locks.request('tab-out-dedup', close) : close());
      if (closed) {
        playCloseSound();
      } else {
        showToast('Tabs changed. No duplicates closed.');
      }
    } catch {
      showToast('Could not close duplicate tabs');
    }
    await fetchOpenTabs();
    renderOpenTabsView();
    syncDuplicateReview();
  }

  const duplicateReviewKeepTabIds = new Map();
  let lastReviewHtml;

  function setReviewBackgroundInert(inert) {
    document.querySelector('.container').inert = inert;
    // A single Undo control follows the active dialog, including during review.
    const toast = document.getElementById('reviewUndoToast');
    const modal = document.getElementById('duplicateReviewModal');
    if (inert) modal.querySelector('.duplicate-review-dialog').append(toast);
    else modal.before(toast);
  }

  function closeDuplicateReview() {
    const modal = document.getElementById('duplicateReviewModal');
    const body = document.getElementById('duplicateReviewBody');
    if (modal) modal.hidden = true;
    if (body) body.textContent = '';
    document.documentElement.classList.remove('duplicate-review-open');
    duplicateReviewKeepTabIds.clear();
    lastReviewHtml = null;
    setReviewBackgroundInert(false);
    const trigger = document.querySelector('[data-action="dedup-all-keep-one"]');
    (trigger || document.querySelector('[data-filter="duplicates"]')).focus({ preventScroll: true });
  }

  function syncDuplicateReview() {
    if (!document.getElementById('duplicateReviewModal').hidden) renderDuplicateReview();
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
    const focused = document.activeElement;
    const focusedTab = focused.dataset.tabId;
    const scrollTop = body.scrollTop;
    const html = `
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
    if (!modal.hidden && html === lastReviewHtml) return;
    lastReviewHtml = html;
    body.innerHTML = html;
    body.scrollTop = scrollTop;
    if (!modal.hidden && !focusedTab && modal.contains(focused)) return;
    document.documentElement.classList.add('duplicate-review-open');
    modal.hidden = false;
    setReviewBackgroundInert(true);
    const sameAction = focusedTab && body.querySelector(
      `[data-action="${focused.dataset.action}"][data-tab-id="${focusedTab}"]`);
    (sameAction || modal.querySelector('.duplicate-review-close')).focus({ preventScroll: true });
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

  // One successful action (including a whole duplicate cleanup) owns the 10s Undo.
  function setCloseUndo(tabs, message, { createdSavedId, reviewTarget } = {}) {
    const entries = tabs.map(tab => ({ tab, restored: false }));
    // Restore lower indices first so later insertions do not shift them.
    entries.sort((a, b) => a.tab.windowId - b.tab.windowId || a.tab.index - b.tab.index);
    setUndo({ entries, message, createdSavedId, reviewTarget });
  }

  function setKeepUndo(reviewTarget, until) {
    setUndo({ message: 'Kept open · Hidden for 30 days', reviewTarget, until });
  }

  function setUndo(operation) {
    clearTimeout(closeUndoTimer);
    closeUndo = { ...operation, expiresAt: Date.now() + CLOSE_UNDO_MS };
    closeUndoTimer = setTimeout(renderCloseUndo, CLOSE_UNDO_MS);
    document.getElementById('toast').classList.remove('visible');
    renderCloseUndo();
  }

  function renderCloseUndo() {
    const toast = document.getElementById('reviewUndoToast');
    if (closeUndo && !reviewBusy && Date.now() >= closeUndo.expiresAt) closeUndo = null;
    toast.hidden = !closeUndo;
    toast.classList.toggle('visible', Boolean(closeUndo));
    if (!closeUndo) return;
    document.getElementById('reviewUndoText').textContent = closeUndo.message;
    const button = document.getElementById('reviewUndoButton');
    button.disabled = reviewBusy;
    button.title = closeUndo.until ? 'Show this URL in Review again' : 'Reopen closed tabs in the background within 10 seconds';
  }

  async function reopenTab(entry, missingBefore) {
    const { tab } = entry;
    const destination = { url: tab.url, active: false };
    if (tab.pinned) destination.pinned = true;
    try {
      await chrome.windows.get(tab.windowId);
      destination.windowId = tab.windowId;
      if (Number.isInteger(tab.index)) destination.index = Math.max(0, tab.index - missingBefore);
    } catch {
      const fallback = await chrome.windows.getCurrent();
      if (Boolean(tab.incognito) !== Boolean(fallback.incognito)) {
        throw new Error('Cannot reopen a tab across private and regular windows.');
      }
      destination.windowId = fallback.id;
    }
    const restored = await chrome.tabs.create(destination);
    entry.restored = true;
    return restored;
  }

  async function undoClose() {
    const operation = closeUndo;
    if (!operation || reviewBusy || Date.now() >= operation.expiresAt) return;
    reviewBusy = true;
    renderReviewPanel();
    renderCloseUndo();
    const { entries, createdSavedId, reviewTarget, until } = operation;
    try {
      if (until) {
        const undone = await undoReviewKeep(reviewTarget.url, until);
        if (closeUndo === operation) {
          closeUndo = null;
          clearTimeout(closeUndoTimer);
          showToast(undone ? 'Keep undone' : 'Keep setting already changed');
        }
        return;
      }
      const missingByWindow = new Map();
      for (const entry of entries) {
        if (entry.restored) continue;
        const { windowId } = entry.tab;
        const missingBefore = missingByWindow.get(windowId) || 0;
        try {
          const restored = await reopenTab(entry, missingBefore);
          if (reviewTarget) reviewTarget.id = restored.id;
        } catch (error) {
          missingByWindow.set(windowId, missingBefore + 1);
          console.warn('[tab-out] Could not reopen tab:', entry.tab.id, error);
        }
      }
      const remaining = entries.filter(entry => !entry.restored).length;
      if (remaining) {
        operation.message = remaining === 1 ? 'Could not reopen one tab. Retry Undo.' : `${remaining} tabs still closed. Retry Undo.`;
        return;
      }
      if (createdSavedId) {
        await updateSavedTabs(deferred => {
          // A later archive or dismissal is an independent user action.
          const index = deferred.findIndex(item => item.id === createdSavedId && item.singleSave && !item.completed && !item.dismissed);
          if (index !== -1) deferred.splice(index, 1);
        });
      }
      if (closeUndo === operation) {
        closeUndo = null;
        clearTimeout(closeUndoTimer);
        showToast(entries.length === 1 ? 'Tab reopened' : `${entries.length} tabs reopened`);
      }
    } catch (error) {
      // Successful entries stay marked, even if the saved-list write needs retrying.
      operation.message = until ? 'Could not undo Keep. Retry Undo.' : 'Tab reopened. Could not remove saved copy. Retry Undo.';
      console.warn('[tab-out] Undo failed:', error);
    } finally {
      reviewBusy = false;
      if (!until && closeUndo === operation && Date.now() >= operation.expiresAt) {
        showToast(entries.every(entry => entry.restored) ? 'Tab reopened. Saved copy kept.' : 'Some tabs are still closed.');
      }
      renderCloseUndo();
      await renderStaticDashboard();
      if (!document.getElementById('duplicateReviewModal').hidden) renderDuplicateReview();
      else if (reviewTarget) focusReviewAfterAction(reviewTarget);
    }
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

  async function handleTabAction(action, chip) {
    const tabId = chip.dataset.tabId ? Number(chip.dataset.tabId) : NaN;
    if (closingTabIds.has(tabId)) return;
    const closing = action !== 'focus-tab';
    if (closing) closingTabIds.add(tabId);
    try {
      await runTabAction(action, chip, tabId);
    } finally {
      if (closing) closingTabIds.delete(tabId);
    }
  }

  async function runTabAction(action, chip, tabId) {
    const url = chip.dataset.tabUrl;
    const saving = action === 'defer-single-tab';
    const refresh = async message => {
      await fetchOpenTabs();
      renderOpenTabsView();
      if (saving) await renderDeferredColumn();
      if (message) showToast(message);
    };

    let tab = await getLiveTab(tabId, url);
    if (!tab) {
      await refresh('This tab changed or closed');
      return;
    }

    if (action === 'focus-tab') {
      try {
        await focusTabById(tabId);
      } catch {
        await refresh('Could not switch to this tab');
      }
      return;
    }

    let createdSavedId;
    if (saving) {
      try {
        const saved = await saveTabForLater(tab);
        if (saved.created) createdSavedId = saved.item.id;
      } catch {
        showToast('Failed to save tab');
        return;
      }

      // The selected tab may have navigated while the saved-list write was pending.
      tab = await getLiveTab(tabId, url);
      if (!tab) {
        await refresh('Saved for later; this tab changed or closed');
        return;
      }
    }

    try {
      await chrome.tabs.remove(tabId);
    } catch {
      await refresh(saving ? 'Saved for later; could not close this tab' : 'Could not close this tab');
      return;
    }

    setCloseUndo([tab], saving ? 'Saved for later' : 'Tab closed', { createdSavedId });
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
    await refresh();
  }

  function middleClickRow(event) {
    if (event.button !== 1 || event.target.closest('.chip-actions, .chip-dupe-badge')) return null;
    return event.target.closest('.page-chip[data-tab-id]');
  }

  // Prevent the browser's middle-button autoscroll. Only a completed click closes a tab.
  document.addEventListener('mousedown', event => {
    if (middleClickRow(event)) event.preventDefault();
  });
  document.addEventListener('auxclick', event => {
    const chip = middleClickRow(event);
    if (!chip) return;
    event.preventDefault();
    void handleTabAction('close-single-tab', chip);
  });

  async function handleCleanupClick(action, actionEl) {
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

    if (action === 'undo-close') {
      await undoClose();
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
      const [membershipChanged, before] = await Promise.all([fetchOpenTabs(), getSystemMemoryInfo()]);
      if (membershipChanged === null) {
        showToast('Could not refresh tabs. Try again.');
        return;
      }
      const current = all ? getRealTabs() : domainGroups.find(g => g.domain === group.domain)?.tabs || [];
      const { count, completed } = sleepTabsOptimistically(current.filter(tab => seen.get(tab.id) === tab.url));
      refreshSleepActionUi(membershipChanged);
      if (!count) {
        showToast('No eligible tabs to put to sleep');
        return;
      }

      const update = showToast(`Putting ${count} tab${count === 1 ? '' : 's'} to sleep…`);
      const slept = await completed;
      if (!slept) {
        update('No tabs were put to sleep');
        return;
      }
      const message = `${slept} tab${slept === 1 ? '' : 's'} put to sleep`;
      update(message);
      const change = await refreshSystemMemoryAfterSleep(before);
      if (change) update(`${message} · ${change}`);
      return;
    }

    // ---- Close duplicates, keep one copy ----
    if (action === 'dedup-keep-one') {
      hideDedupTip();
      const urlsEncoded = actionEl.dataset.dupeUrls || '';
      const urls = urlsEncoded.split(',').map(u => decodeURIComponent(u)).filter(Boolean);
      if (urls.length === 0) return;

      await closeDuplicates(urls);
    }
  }

  return {
    closeDuplicateReview, setCloseUndo, setKeepUndo, renderCloseUndo, syncDuplicateReview, handleTabAction,
    handleCleanupClick
  };
})();
