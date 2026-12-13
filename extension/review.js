'use strict';

const {
  loadReviewSnoozes, findReviewTab, focusReviewAfterAction, renderNeedsReviewMount,
  handleReviewClick
} = (() => {
  const REVIEW_INACTIVE_MS = 7 * 24 * 60 * 60 * 1000;
  const REVIEW_SNOOZE_MS = 30 * 24 * 60 * 60 * 1000;

  let reviewSnoozesByUrl = {};
  let isNeedsReviewExpanded = false;
  // Membership and order are fixed for this page, including completed groups.
  let reviewSessionGroups = null;
  let reviewSessionWindowIds = [];
  let expandedReviewDomain = null;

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
    renderCloseUndo();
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
            const result = await saveTabForLater(target, candidate.createdSavedId);
            saved = true;
            if (result.created) candidate.createdSavedId = result.item.id;
            // Saving is asynchronous: never close a page that changed meanwhile.
            target = await getReviewActionTarget(candidate);
          }
          if (target) {
            await chrome.tabs.remove(target.id);
            setCloseUndo([target], action === 'review-save' ? 'Saved for later' : 'Tab closed', {
              reviewTarget: candidate,
              createdSavedId: action === 'review-save' ? candidate.createdSavedId : null,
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
      renderCloseUndo();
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
        <button class="review-tab-title" data-action="review-focus" data-review-tab-id="${tab.id}" data-preview-url="${escapeHtml(tab.url)}">${escapeHtml(title)}</button>
        <span class="review-tab-meta">${escapeHtml(hostname)} · Last opened ${formatInactiveDuration(tab.lastAccessed)} ago${escapeHtml(copyLabel)}</span>
      </div>
      <div class="review-tab-actions" aria-label="Actions for ${escapeHtml(title)}">
        <button class="action-btn review-close" data-action="review-close" ${attrs}>Close</button>
        <button class="action-btn review-save" data-action="review-save" ${attrs}>Save &amp; close</button>
        <button class="action-btn review-keep" data-action="review-keep" ${attrs}>Keep for 30 days</button>
      </div>
      ${tab.error ? `<p class="review-tab-error" role="alert">${escapeHtml(tab.error)}</p>` : ''}
    </div>`;
  }

  function formatReviewCount(count) {
    return count === 1 ? '1 tab needs review' : `${count} tabs need review`;
  }

  function renderNeedsReview() {
    const reviewGroups = getReviewSessionGroups();
    if (reviewGroups.length === 0) return '';

    const groupCount = reviewGroups.length;
    const tabCount = reviewGroups.reduce((total, group) => total + getRemainingReviewTabs(group).length, 0);
    const summary = tabCount === 0 ? 'All reviewed for now' : `${groupCount} group${groupCount === 1 ? '' : 's'} · ${formatReviewCount(tabCount)}`;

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
            <span>${count ? `${formatReviewCount(count)} · oldest ${oldestFor}` : 'All reviewed'}</span>
          </div>
          <div class="needs-review-actions">
            <button class="action-btn review-tabs" data-action="review-tabs" data-review-domain="${escapeHtml(domain)}" aria-expanded="${expanded}" aria-controls="${panelId}" aria-label="${expanded ? 'Collapse' : 'Review'} ${escapeHtml(label)}">${expanded ? 'Collapse' : 'Review'}</button>
          </div>
        </div>
        <div class="review-group-body" id="${panelId}" ${expanded ? '' : 'hidden'}>
          ${candidates.length ? candidates.map(tab => renderReviewCandidate(tab, group)).join('') : '<p class="review-complete" role="status">All reviewed. Choose another group when you are ready.</p>'}
          ${candidates.length ? '<p class="review-hint">Kept tabs stay open. Review skips all copies of the same URL for 30 days.</p>' : ''}
        </div>
        </div>`;
    }).join('');

    return `
      <section class="needs-review${isNeedsReviewExpanded ? ' is-expanded' : ''}" aria-label="Review">
        <div class="needs-review-summary">
          <div>
            <div class="needs-review-heading">Review</div>
            <span>${summary}</span>
          </div>
          <button class="needs-review-toggle" data-action="toggle-needs-review" aria-expanded="${isNeedsReviewExpanded}" aria-label="${isNeedsReviewExpanded ? 'Collapse' : 'Show'} review">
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

  async function handleReviewClick(action, actionEl) {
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
  }

  return {
    loadReviewSnoozes, findReviewTab, focusReviewAfterAction, renderNeedsReviewMount,
    handleReviewClick
  };
})();
