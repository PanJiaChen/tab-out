'use strict';

const {
  closeDuplicateReview, syncDuplicateReview, handleTabAction,
  handleCleanupClick
} = (() => {
  const closingTabIds = new Set();

  // Validate the keep and close targets together, inside the lock shared by Tab Out pages.
  async function closeDuplicates(urls, selection = null) {
    const preferences = selection ? duplicateReviewKeepTabIds : undefined;
    const displayed = getDuplicateTabGroups(getRealTabs(), preferences)
      .filter(group => urls.includes(group.url) && group.extras.length);
    const close = async () => {
      const live = groupTabsByUrl(await chrome.tabs.query({}));
      const toClose = [];
      for (const group of displayed) {
        if (selection && group.keep.id !== selection.keepId) continue;
        const targets = recheckExtras(group, live.get(group.url) || [], preferences?.get(group.url));
        for (const tab of targets) {
          if (!selection || selection.closeId === tab.id) toClose.push(tab);
        }
      }
      if (!toClose.length) return false;
      await chrome.tabs.remove(selection ? toClose[0].id : toClose.map(tab => tab.id));
      setCloseUndo(toClose, toClose.length === 1 ? 'Duplicate closed' : `${toClose.length} duplicates closed`);
      return true;
    };

    try {
      const closed = await withDuplicateLock(close);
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

  function protectionLabel(tab) {
    if (!stableTab(tab)) return 'Navigating · Keeping';
    if (tab.pinned) return 'Pinned · Keeping';
    if (tab.audible) return 'Playing audio · Keeping';
    return 'Keeping';
  }

  function renderDuplicateReview() {
    const modal = document.getElementById('duplicateReviewModal');
    const body = document.getElementById('duplicateReviewBody');
    if (!modal || !body) return;

    const groups = getDuplicateTabGroups(getRealTabs(), duplicateReviewKeepTabIds)
      .filter(group => group.extras.length);
    if (groups.length === 0) {
      closeDuplicateReview();
      return;
    }

    const duplicateCount = countExtraCopies(groups);
    const focused = document.activeElement;
    const focusedTab = focused.dataset.tabId;
    const scrollTop = body.scrollTop;
    const html = `
      <p class="duplicate-review-summary"><strong>${duplicateCount} extra tab${duplicateCount !== 1 ? 's' : ''} to review</strong><span>Active, pinned and audible tabs stay open.</span></p>
      <div class="duplicate-review-groups">
        ${groups.map(group => {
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
                  const isKeep = tab.id === group.keep.id;
                  const locked = !stableTab(tab) || protectedTab(tab);
                  const canChoose = !locked && !protectedTab(group.keep);
                  const tabTitle = cleanTitle(smartTitle(tab.title, tab.url));
                  const safeTabId = escapeHtml(tab.id);
                  const safeUrl = escapeHtml(encodeURIComponent(group.url));
                  return `
                    <div class="duplicate-review-tab ${isKeep || locked ? 'is-keep' : ''}">
                      <div class="duplicate-review-tab-copy">
                        <strong>${escapeHtml(tabTitle)}</strong>
                        <span>${tabLocation(tab)}</span>
                      </div>
                      <div class="duplicate-review-tab-actions">
                        ${locked ? `<span class="duplicate-protected">${protectionLabel(tab)}</span>` : ''}
                        ${canChoose ? `<button class="action-btn ${isKeep ? 'primary' : ''}" data-action="keep-duplicate-tab" data-tab-id="${safeTabId}" data-duplicate-url="${safeUrl}" aria-pressed="${isKeep}" aria-label="Keep tab: ${escapeHtml(tabTitle)}">${isKeep ? 'Keeping' : 'Keep this'}</button>` : ''}
                        ${isKeep || locked ? '' : `<button class="action-btn danger" data-action="close-duplicate-tab" data-keep-id="${group.keep.id}" data-tab-id="${safeTabId}" data-duplicate-url="${safeUrl}" aria-label="Close duplicate tab: ${escapeHtml(tabTitle)}">Close</button>`}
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
    if (!countExtraCopies(getDuplicateTabGroups(getRealTabs()))) {
      renderOpenTabsSectionCount();
      showToast('No eligible duplicates to close');
      return;
    }
    renderDuplicateReview();
  }

  // Chrome can expose dashboard copies under either new-tab URL.
  async function closeTabOutDupes() {
    const displayed = duplicatePlan(openTabs.filter(tab => tab.isTabOut));
    const close = async () => {
      const tabs = await chrome.tabs.query({});
      const targets = recheckExtras(displayed, tabs.filter(tab => isTabOutUrl(tab.url)));
      if (!targets.length) {
        showToast('Tabs changed. No extra tabs closed.');
        return;
      }
      await chrome.tabs.remove(targets.map(tab => tab.id));
      playCloseSound();
      setCloseUndo(targets, targets.length === 1 ? 'Extra tab closed' : `${targets.length} extra tabs closed`);
    };
    try {
      await withDuplicateLock(close);
    } catch {
      showToast('Could not close extra tabs');
    }
    await fetchOpenTabs();
    renderOpenTabsView();
    checkTabOutDupes();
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
      const keepId = Number(actionEl.dataset.keepId);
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
      const skipped = count - slept;
      const message = `${slept} tab${slept === 1 ? '' : 's'} put to sleep` +
        (skipped ? ` · ${skipped} skipped` : '');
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
    closeDuplicateReview, syncDuplicateReview, handleTabAction,
    handleCleanupClick
  };
})();
