'use strict';

// Shared by search and filter navigation, and by review and undo respectively.
let activeFilter = 'open';
let reviewBusy = false;

function initializeMast() {
  const platform = navigator.userAgentData?.platform || navigator.platform;
  const isMac = /Mac|iPhone|iPad/i.test(platform);
  document.querySelector('.tab-search-shortcut').textContent = isMac ? '⌘ K' : 'Ctrl K';
  tabSearch.setAttribute('aria-keyshortcuts', isMac ? 'Meta+K' : 'Control+K');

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
    if (document.hidden) return;
    updateGreetingAndDate();
    void renderSystemMemoryPanel({ silent: true });
  });
}

function renderPlayingTabs() {
  const tabs = openTabs.filter(tab => !tab.isTabOut && tab.audible && !tab.mutedInfo?.muted);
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

// Keep one read in flight and coalesce bursts (including window moves) into
// a single snapshot. Never paint an answer superseded by a later event.
function watchTabChanges() {
  const api = chrome.tabs;
  const fields = ['url', 'pendingUrl', 'title', 'status', 'discarded', 'frozen',
    'audible', 'mutedInfo', 'pinned', 'autoDiscardable'];
  let revision = 0;
  let timer = null;
  let pending = false;

  function schedule(delay = 80, retry = false) {
    if (document.hidden || pending || timer !== null) return;
    timer = setTimeout(() => refresh(retry), delay);
  }

  function invalidate() {
    revision++;
    schedule();
  }

  async function refresh(retry) {
    timer = null;
    if (document.hidden) return;
    pending = true;
    const requested = revision;
    const current = () => !document.hidden && requested === revision;
    let applied;
    try {
      applied = await fetchOpenTabs({ current });
      if (!current() || applied === null) return;
      renderTabChanges();
    } finally {
      pending = false;
      if (revision !== requested) schedule();
      else if (applied === null && !retry) schedule(400, true);
    }
  }

  api.onUpdated.addListener((_id, change) => {
    if (fields.some(field => field in change)) invalidate();
  });
  for (const event of [api.onCreated, api.onRemoved, api.onReplaced, api.onMoved,
    api.onAttached, api.onDetached, api.onActivated]) {
    event.addListener(invalidate);
  }
  document.addEventListener('visibilitychange', () => {
    revision++;
    clearTimeout(timer);
    timer = null;
    if (!document.hidden) schedule(0);
  });
}

function renderTabChanges() {
  const scrollTop = window.scrollY;
  const focused = document.activeElement;
  const row = focused.closest('.page-chip[data-tab-id]');
  renderPlayingTabs();
  checkTabOutDupes();
  renderOpenTabsView({ syncing: true });
  syncDuplicateReview();
  syncTabPreview();

  // A changed card can replace a focused button. Only restore the same target.
  if (row && !focused.isConnected) {
    const replacement = document.querySelector(`.page-chip[data-tab-id="${row.dataset.tabId}"]`);
    if (replacement?.dataset.tabUrl === row.dataset.tabUrl) {
      const selector = focused.matches('.chip-target') ? '.chip-target' : `[data-action="${focused.dataset.action}"]`;
      replacement.querySelector(selector)?.focus({ preventScroll: true });
    }
  }
  if (scrollTop !== window.scrollY) window.scrollTo(0, scrollTop);
}

/**
 * checkTabOutDupes()
 *
 * Show the total dashboard count and offer to close only eligible extras.
 */
function checkTabOutDupes() {
  const tabOutTabs = openTabs.filter(t => t.isTabOut);
  const banner  = document.getElementById('tabOutDupeBanner');
  const countEl = document.getElementById('tabOutDupeCount');
  if (!banner) return;

  const count = duplicatePlan(tabOutTabs).extras.length;
  if (count) {
    banner.querySelector('button').textContent = `Close ${count} extra${count === 1 ? '' : 's'}`;
    if (countEl) countEl.textContent = tabOutTabs.length;
    banner.style.display = 'flex';
  } else {
    banner.style.display = 'none';
  }
}

let parkedGrid = null;

function renderOpenTabsView({ syncing = false } = {}) {
  const views = getTabViews();
  const query = getTabSearchQuery();
  const saved = activeFilter === 'saved';
  const filtered = activeFilter !== 'open' || Boolean(query);
  document.body.toggleAttribute('data-filtered', filtered);
  const reviewing = activeFilter === 'review';
  document.getElementById('openTabsSection').style.display = saved || reviewing ? 'none' : 'block';
  document.getElementById('reviewPanel').hidden = !reviewing;
  document.getElementById('deferredColumn').hidden = !saved;
  renderOpenTabsSectionCount(views);
  if (reviewing) {
    renderReviewPanel(views.review);
    return;
  }
  if (saved) {
    parkedGrid = null;
    if (!syncing) renderSavedView();
    return;
  }

  const container = document.getElementById('openTabsMissions');
  const tabs = views[activeFilter];
  container.classList.toggle('search-active', Boolean(query));

  if (query) {
    // Park at most one grid. On return, reconcile it against the latest snapshot.
    if (container.dataset.layout) {
      hideDedupTip();
      parkedGrid = { layout: container.dataset.layout, columns: [...container.children] };
      delete container.dataset.layout;
      container.replaceChildren();
    }
    renderTabSearchResults(container, query, tabs);
  } else if (!tabs.length) {
    parkedGrid = null;
    delete container.dataset.layout;
    if (activeFilter === 'open') container.innerHTML = renderEmptyState();
    else container.innerHTML = `<div class="filter-empty">No ${activeFilter === 'sleeping' ? 'sleeping' : 'duplicate'} tabs.</div>`;
  } else {
    if (parkedGrid?.layout === activeFilter && parkedGrid.columns.length === columnCount()) {
      container.replaceChildren(...parkedGrid.columns);
      container.dataset.layout = activeFilter;
    }
    parkedGrid = null;
    renderDomainCards(container, tabs);
  }
  highlightSearch(container, '.chip-text, .chip-site', query);
  syncSearchSelection();
}

let lastActionsHtml;

function renderOpenTabsSectionCount(views = getTabViews()) {
  for (const button of document.querySelectorAll('[data-filter]')) {
    const filter = button.dataset.filter;
    const pressed = String(filter === activeFilter);
    if (button.getAttribute('aria-pressed') !== pressed) button.setAttribute('aria-pressed', pressed);
    const count = button.querySelector('.num');
    const value = String(views[filter].length);
    if (count.textContent !== value) count.textContent = value;
  }
  const actions = document.getElementById('openTabsSectionCount');
  let html = '';

  if (!getTabSearchQuery() && activeFilter === 'open') {
    const sleep = renderFreeMemoryButton(views.open, 'free-memory-all', (count, noun) => `Sleep ${count} inactive ${noun}`);
    const count = domainGroups.length;
    html = `<span class="group-summary">${count} group${count === 1 ? '' : 's'}</span>${sleep}`;
  } else if (!getTabSearchQuery() && activeFilter === 'duplicates' && views.extraCopies) {
    const count = views.extraCopies;
    html = `<button class="action-btn primary" data-action="dedup-all-keep-one" title="${count} extra tab${count === 1 ? '' : 's'} to review">Review duplicates</button>`;
  }
  if (lastActionsHtml !== html) {
    actions.innerHTML = html;
    lastActionsHtml = html;
  }
}

/** Fetch open tabs, group them by domain, and render the dashboard sections. */
async function renderStaticDashboard() {
  await Promise.all([fetchOpenTabs(), loadReviewSnoozes()]);
  renderPlayingTabs();
  renderOpenTabsView();
  checkTabOutDupes();
  await Promise.all([renderSystemMemoryPanel(), renderDeferredColumn()]);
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

document.addEventListener('click', async (e) => {
  // Walk up the DOM to find the nearest element with data-action
  const actionEl = e.target.closest('[data-action]');
  if (!actionEl) return;

  const action = actionEl.dataset.action;

  // Grouped rows still focus by URL, but destructive actions always use an exact ID.
  const chip = actionEl.closest('.page-chip[data-tab-id]');
  if (chip && (action === 'close-single-tab' || action === 'defer-single-tab' ||
      (action === 'focus-tab' && chip.closest('.search-results-card, .domain-card[data-filtered], [data-inline-copy]')))) {
    await handleTabAction(action, chip);
    return;
  }

  if (action === 'focus-tab-search') {
    tabSearch.focus({ preventScroll: true });
    return;
  }

  if (action === 'clear-tab-search') {
    clearSearch();
    return;
  }

  // ---- Refresh system memory snapshot ----
  if (action === 'refresh-system-memory') {
    await renderSystemMemoryPanel();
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

  if (action === 'expand-chips' || action === 'collapse-chips') return toggleOverflow(action, actionEl);
  if (action === 'check-deferred' || action === 'dismiss-deferred') return handleSavedClick(action, actionEl);
  if (action.startsWith('review-')) {
    // A second click can land on the next suggestion after the first row disappears.
    if (e.detail > 1 && ['review-close', 'review-save', 'review-keep'].includes(action)) return;
    return handleReviewClick(action, actionEl);
  }
  await handleCleanupClick(action, actionEl);
});

initializeMast();
initializeLayout();
watchTabChanges();
renderStaticDashboard();
