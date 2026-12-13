'use strict';

// The stack lives only in this dashboard. Each action keeps its own deadline.
const { setCloseUndo, setKeepUndo, renderCloseUndo, undoClose } = (() => {
  const UNDO_MS = 10_000;
  const stack = [];
  let timer;

  function setCloseUndo(tabs, message, { createdSavedId, reviewTarget } = {}) {
    const entries = tabs.map(({ id, url, index, windowId, pinned, incognito }) => ({
      tab: { id, url, index, windowId, pinned, incognito }, restored: false,
    }));
    // Restore lower indices first so later insertions do not shift them.
    entries.sort((a, b) => a.tab.windowId - b.tab.windowId || a.tab.index - b.tab.index);
    setUndo({ entries, message, createdSavedId, reviewTarget });
  }

  function setKeepUndo(reviewTarget, until) {
    setUndo({ message: 'Kept open · Hidden for 30 days', reviewTarget, until });
  }

  function setUndo(operation) {
    stack.push({ ...operation, expiresAt: Date.now() + UNDO_MS });
    document.getElementById('toast').classList.remove('visible');
    renderCloseUndo();
  }

  function renderCloseUndo() {
    clearTimeout(timer);
    const now = Date.now();
    while (stack.length && stack[0].expiresAt <= now) stack.shift();
    const latest = stack.at(-1);
    const toast = document.getElementById('reviewUndoToast');
    toast.hidden = !latest;
    toast.classList.toggle('visible', Boolean(latest));
    if (!latest) return;
    timer = setTimeout(renderCloseUndo, stack[0].expiresAt - now);
    document.getElementById('reviewUndoText').textContent = latest.message;
    const count = document.getElementById('undoCount');
    count.hidden = stack.length === 1;
    count.textContent = count.hidden ? '' : `${stack.length} actions`;
    const button = document.getElementById('reviewUndoButton');
    button.disabled = reviewBusy;
    button.title = latest.until ? 'Show this URL in Review again' : 'Reopen closed tabs in the background within 10 seconds';
  }

  function finishUndo(operation, message) {
    // A new close may have completed while Chrome was reopening tabs.
    const index = stack.indexOf(operation);
    if (index !== -1) stack.splice(index, 1);
    if (!stack.length) showToast(message);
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
    const operation = stack.at(-1);
    if (!operation || reviewBusy || Date.now() >= operation.expiresAt) return;
    reviewBusy = true;
    renderReviewPanel();
    renderCloseUndo();
    const { entries, createdSavedId, reviewTarget, until } = operation;
    let incomplete = false;
    try {
      if (until) {
        const undone = await undoReviewKeep(reviewTarget.url, until);
        finishUndo(operation, undone ? 'Keep undone' : 'Keep setting already changed');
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
        incomplete = true;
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
      finishUndo(operation, entries.length === 1 ? 'Tab reopened' : `${entries.length} tabs reopened`);
    } catch (error) {
      incomplete = true;
      // Successful entries stay marked, even if the saved-list write needs retrying.
      operation.message = until ? 'Could not undo Keep. Retry Undo.' : 'Tab reopened. Could not remove saved copy. Retry Undo.';
      console.warn('[tab-out] Undo failed:', error);
    } finally {
      reviewBusy = false;
      if (incomplete && !until && Date.now() >= operation.expiresAt) {
        showToast(entries.every(entry => entry.restored) ? 'Tab reopened. Saved copy kept.' : 'Some tabs are still closed.');
      }
      renderCloseUndo();
      await renderStaticDashboard();
      if (!document.getElementById('duplicateReviewModal').hidden) syncDuplicateReview();
      else if (reviewTarget) focusReviewAfterAction(reviewTarget);
    }
  }

  return { setCloseUndo, setKeepUndo, renderCloseUndo, undoClose };
})();
