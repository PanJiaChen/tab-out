'use strict';

const {
  loadReviewSnoozes, undoReviewKeep, getReviewTabs, renderReviewPanel, handleReviewClick, focusReviewAfterAction
} = (() => {
  const DAY = 86400000;
  const panel = document.getElementById('reviewPanel');
  let snoozes = {};
  let segment = 'all';
  let comparison = null;
  let lastHtml;
  let rows = new Map();
  let cachedGroups;
  let suggestions = [];
  let expiresAt = 0;

  function applySnoozes(value) {
    snoozes = value || {};
    cachedGroups = null;
  }

  async function loadReviewSnoozes() {
    try {
      const data = await chrome.storage.local.get('reviewSnoozesByUrl');
      applySnoozes(data.reviewSnoozesByUrl);
    } catch {
      // Retain the last known choices on a transient read failure.
    }
  }

  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area !== 'local' || !changes.reviewSnoozesByUrl) return;
    applySnoozes(changes.reviewSnoozesByUrl.newValue);
    renderOpenTabsSectionCount();
    renderReviewPanel();
  });

  function updateSnooze(url, undoUntil) {
    const write = async () => {
      const { reviewSnoozesByUrl: stored = {} } = await chrome.storage.local.get('reviewSnoozesByUrl');
      const now = Date.now();
      const next = Object.fromEntries(Object.entries(stored).filter(([, until]) => until > now));
      if (undoUntil) {
        // A newer Keep in another dashboard takes precedence.
        if (next[url] !== undoUntil) return false;
        delete next[url];
      } else {
        next[url] = now + 30 * DAY;
      }
      await chrome.storage.local.set({ reviewSnoozesByUrl: next });
      applySnoozes(next);
      return undoUntil ? true : next[url];
    };
    return navigator.locks ? navigator.locks.request('tab-out-review-snoozes', write) : write();
  }

  function protectedTab(tab) {
    return tab.active || tab.pinned || tab.audible;
  }

  function inactive(tab, now) {
    return Number.isFinite(tab.lastAccessed) && tab.lastAccessed > 0 && now - tab.lastAccessed >= 7 * DAY;
  }

  function keeper(copies) {
    return copies.find(tab => tab.active) || copies.find(protectedTab) ||
      copies.reduce((best, tab) => (tab.lastAccessed || 0) > (best.lastAccessed || 0) ? tab : best);
  }

  // Derive both the badge and the list from the same open-tab snapshot. Never
  // offer the retained copy a second time as an inactive suggestion.
  function getReviewTabs() {
    const now = Date.now();
    if (cachedGroups === domainGroups && now < expiresAt) return suggestions;
    expiresAt = Infinity;
    const extras = [];
    const stale = [];
    for (const group of domainGroups) {
      if (group.domain === '__landing-pages__') continue;
      const byUrl = new Map();
      for (const tab of group.tabs) {
        if (tab.id == null || !matchesCurrentUrl(tab, tab.url)) continue;
        if (snoozes[tab.url] > now) {
          expiresAt = Math.min(expiresAt, snoozes[tab.url]);
          continue;
        }
        if (!byUrl.has(tab.url)) byUrl.set(tab.url, []);
        byUrl.get(tab.url).push(tab);
      }
      for (const copies of byUrl.values()) {
        const keep = copies.length > 1 ? keeper(copies) : null;
        for (const tab of copies) {
          if (tab === keep || protectedTab(tab)) continue;
          if (!keep && !inactive(tab, now)) {
            if (tab.lastAccessed > 0) expiresAt = Math.min(expiresAt, tab.lastAccessed + 7 * DAY);
            continue;
          }
          const previous = rows.get(tab.id);
          const item = { ...tab, keep };
          if (previous?.url === tab.url) {
            item.createdSavedId = previous.createdSavedId;
            item.error = previous.error;
          }
          (keep ? extras : stale).push(item);
        }
      }
    }
    suggestions = extras.concat(stale.sort((a, b) => a.lastAccessed - b.lastAccessed));
    rows = new Map(suggestions.map(item => [item.id, item]));
    cachedGroups = domainGroups;
    return suggestions;
  }

  async function getActionTarget(item) {
    const tabs = await chrome.tabs.query({});
    const target = tabs.find(tab => tab.id === item.id);
    if (!target) {
      showToast('This tab is already closed');
      return null;
    }
    if (!matchesCurrentUrl(target, item.url)) throw new Error('This tab has navigated elsewhere.');
    if (protectedTab(target)) throw new Error('This tab is now active, pinned, or playing audio.');
    const copies = tabs.filter(tab => matchesCurrentUrl(tab, item.url));
    if (item.keep) {
      if (!copies.some(tab => tab.id === item.keep.id) || keeper(copies).id !== item.keep.id) {
        throw new Error('The copy to keep has changed. Check the open copies again.');
      }
    } else if (copies.length !== 1 || !inactive(target, Date.now())) {
      throw new Error('This tab is no longer inactive or has another copy.');
    }
    return target;
  }

  async function closeItem(item, save) {
    let target = await getActionTarget(item);
    if (!target) return;
    if (save) {
      const result = await saveTabForLater(target, item.createdSavedId);
      if (result.created) item.createdSavedId = result.item.id;
      target = await getActionTarget(item);
      if (!target) return;
    }
    await chrome.tabs.remove(target.id);
    setCloseUndo([target], save ? 'Saved for later' : item.keep ? 'Duplicate closed' : 'Tab closed', {
      reviewTarget: { id: item.id },
      createdSavedId: save ? item.createdSavedId : null,
    });
  }

  async function handleReviewAction(action, item) {
    if (reviewBusy || (item.keep && action === 'review-save')) return;
    const restoreFocus = panel.contains(document.activeElement);
    reviewBusy = true;
    item.error = '';
    renderReviewPanel();
    renderCloseUndo();
    try {
      if (action === 'review-keep') {
        const until = await updateSnooze(item.url);
        setKeepUndo({ id: item.id, url: item.url }, until);
      } else {
        const close = () => closeItem(item, action === 'review-save');
        if (item.keep && navigator.locks) await navigator.locks.request('tab-out-dedup', close);
        else await close();
      }
      await renderStaticDashboard();
    } catch (error) {
      const current = rows.get(item.id);
      const message = error.message || 'Could not complete this action.';
      if (current?.url === item.url) {
        current.createdSavedId = item.createdSavedId;
        current.error = `${item.createdSavedId ? 'Saved, but not closed. ' : ''}${message} You can retry.`;
      } else showToast(message);
      if (item.createdSavedId) await renderDeferredColumn();
    } finally {
      reviewBusy = false;
      renderReviewPanel();
      renderCloseUndo();
      if (restoreFocus && (document.activeElement === document.body || panel.contains(document.activeElement))) {
        focusReviewAfterAction(item);
      }
    }
  }

  function focusReviewAfterAction(item) {
    if (activeFilter !== 'review') return;
    const title = panel.querySelector(`[data-review-row-id="${item.id}"] .review-tab-title`);
    (title || panel.querySelector('[aria-pressed="true"]'))?.focus({ preventScroll: true });
  }

  function lastOpened(tab) {
    if (!Number.isFinite(tab.lastAccessed) || tab.lastAccessed <= 0) return '';
    const days = Math.floor((Date.now() - tab.lastAccessed) / DAY);
    if (days < 1) return 'Opened today';
    return `Last opened ${days} day${days === 1 ? '' : 's'} ago`;
  }

  function renderComparison(item) {
    const line = (tab, label) => `<div><span>${escapeHtml(tabLocation(tab))}</span>
      <span>${lastOpened(tab)}</span><b>${label}</b></div>`;
    return `<div class="review-comparison" id="compare-${item.id}">
      <p dir="ltr">${escapeHtml(previewAddress(item.url))}</p>
      ${line(item.keep, 'Stays open')}${line(item, 'Extra copy')}
    </div>`;
  }

  function renderRow(item) {
    const { id, keep, url } = item;
    const title = escapeHtml(item.title || url);
    const favicon = localFaviconUrl(url);
    const location = keep ? tabLocation(item) + ' · ' : '';
    const attrs = `data-review-tab-id="${id}" ${reviewBusy ? 'disabled' : ''}`;
    const expanded = comparison === id;
    const reason = keep
      ? `<button class="review-copy" data-action="review-compare" data-review-tab-id="${id}"
          aria-expanded="${expanded}" ${expanded ? `aria-controls="compare-${id}"` : ''} title="Compare open copies">
          <svg aria-hidden="true" viewBox="0 0 24 24"><rect x="8" y="8" width="13" height="13" rx="2"/><path d="M4 16H3a1 1 0 0 1-1-1V4a2 2 0 0 1 2-2h11v2"/></svg>
          Extra copy <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg></button>`
      : `<span class="review-age">${lastOpened(item)}</span>`;
    return `<article class="review-tab" data-review-row-id="${id}">
      <div class="review-line">
        <span class="review-icon">${favicon ? `<img src="${escapeHtml(favicon)}" alt="">` : ICONS.tabs}</span>
        <div class="review-tab-info">
          <button class="review-tab-title" data-action="review-focus" data-review-tab-id="${id}" data-preview-url="${escapeHtml(url)}">${title}</button>
          <span class="review-tab-meta">${escapeHtml(location + friendlyDomain(item.host))}</span>
        </div>
        ${reason}
        <div class="review-tab-actions" aria-label="Actions for ${title}">
          <button class="action-btn review-close" data-action="review-close" ${attrs}
            title="${keep ? `Close ${tabLocation(item)} and keep ${tabLocation(keep)}` : 'Close tab'}">${keep ? 'Close copy' : 'Close'}</button>
          ${keep ? '' : `<button class="action-btn review-save" data-action="review-save" ${attrs}>${ICONS.bookmark}Save &amp; close</button>`}
          <button class="action-btn review-keep" data-action="review-keep" ${attrs} title="Leave open and hide this URL from Review for 30 days">Keep for 30 days</button>
        </div>
      </div>
      ${keep && expanded ? renderComparison(item) : ''}
      ${item.error ? `<p class="review-tab-error" role="alert">${escapeHtml(item.error)}</p>` : ''}
    </article>`;
  }

  function renderReviewPanel(items = getReviewTabs()) {
    if (activeFilter !== 'review') return;
    if (comparison !== null && !rows.get(comparison)?.keep) comparison = null;
    const query = getTabSearchQuery();
    const extras = items.filter(item => item.keep);
    const inactive = items.filter(item => !item.keep);
    const sections = { all: items, copies: extras, inactive };
    const labels = { all: 'All suggestions', copies: 'Extra copies', inactive: 'Inactive tabs' };
    const filtered = sections[segment];
    const visible = query ? getTabSearchResults(query, filtered) : filtered;
    const empty = query ? 'No matching tabs' : !items.length ? 'All reviewed for now'
      : segment === 'copies' ? 'No extra copies' : 'No inactive tabs';
    const html = `<nav class="review-filters" aria-label="Filter suggestions">
      ${Object.entries(labels).map(([key, label]) => `<button data-action="review-filter" data-segment="${key}"
        aria-pressed="${segment === key}">${label}<span>${sections[key].length}</span></button>`).join('')}
      </nav><div class="review-list">
        ${visible.length ? visible.map(renderRow).join('') : `<div class="review-empty" role="status">${empty}</div>`}
      </div>`;
    if (lastHtml !== html) {
      const focus = panel.contains(document.activeElement) ? document.activeElement.dataset : null;
      panel.innerHTML = html;
      lastHtml = html;
      if (focus) {
        const replacement = [...panel.querySelectorAll('button')].find(button =>
          button.dataset.action === focus.action && button.dataset.segment === focus.segment &&
          button.dataset.reviewTabId === focus.reviewTabId);
        replacement?.focus({ preventScroll: true });
      }
      syncTabPreview();
    }
    highlightSearch(panel, '.review-tab-title, .review-tab-meta', query);
    syncSearchSelection();
  }

  async function handleReviewClick(action, button) {
    if (activeFilter !== 'review' || !panel.contains(button)) return;
    if (action === 'review-filter') {
      segment = button.dataset.segment;
      renderReviewPanel();
      return;
    }
    const item = rows.get(Number(button.dataset.reviewTabId));
    if (!item) return;
    if (action === 'review-compare') {
      comparison = comparison === item.id ? null : item.id;
      renderReviewPanel();
    } else if (action === 'review-focus') {
      try {
        if (!await getLiveTab(item.id, item.url)) throw new Error('This tab has changed or closed.');
        await focusTabById(item.id);
      } catch (error) {
        item.error = error.message || 'Could not open this tab.';
        renderReviewPanel();
      }
    } else if (['review-close', 'review-save', 'review-keep'].includes(action)) {
      await handleReviewAction(action, item);
    }
  }

  return {
    loadReviewSnoozes, undoReviewKeep: updateSnooze, getReviewTabs, renderReviewPanel, handleReviewClick, focusReviewAfterAction
  };
})();
