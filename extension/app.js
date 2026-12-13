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
    if (!document.hidden) updateGreetingAndDate();
  });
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
    refreshReopenedTab(_id, change);
    if ('audible' in change || 'mutedInfo' in change || (tab.audible && ('title' in change || 'url' in change))) refresh();
  });
  // Positions disambiguate matching titles, including after a tab moves between windows.
  for (const event of [api.onCreated, api.onRemoved, api.onReplaced, api.onMoved, api.onAttached]) {
    event.addListener(refresh);
  }
  document.addEventListener('visibilitychange', refresh);
  refresh();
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

let parkedGrid = null;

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
    parkedGrid = null;
    renderSavedView();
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

/** Fetch open tabs, group them by domain, and render the dashboard sections. */
async function renderStaticDashboard() {
  await Promise.all([fetchOpenTabs(), loadReviewSnoozes()]);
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
  if (action === 'toggle-needs-review' || action.startsWith('review-')) return handleReviewClick(action, actionEl);
  await handleCleanupClick(action, actionEl);
});

initializeMast();
initializeLayout();
watchPlayingTabs();
renderStaticDashboard();
