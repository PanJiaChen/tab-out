'use strict';

const tabSearch = document.getElementById('tabSearch');

const {
  getTabSearchQuery, getTabSearchResults, renderTabSearchResults, syncSearchSelection, clearSearch
} = (() => {
  function getTabSearchQuery() {
    return tabSearch.value.trim();
  }

  function getTabSearchTerms(query = getTabSearchQuery()) {
    return query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  }

  // Titles and URLs are immutable within one Chrome or saved-list snapshot.
  const searchTextCache = new WeakMap();

  function getTabSearchText(tab) {
    if (searchTextCache.has(tab)) return searchTextCache.get(tab);
    let domain = '';
    try { domain = new URL(tab.url).hostname; } catch {}
    const text = [tab.title || '', tab.url || '', domain].join(' ').toLocaleLowerCase();
    searchTextCache.set(tab, text);
    return text;
  }

  function getTabSearchResults(query, tabs) {
    const terms = getTabSearchTerms(query);
    if (terms.length === 0) return [];
    return tabs.filter(tab => {
      const searchableText = getTabSearchText(tab);
      return terms.every(term => searchableText.includes(term));
    });
  }

  const searchRows = new WeakMap();

  function renderTabSearchResults(container, query, tabs) {
    const matches = getTabSearchResults(query, tabs);
    if (!matches.length) {
      container.innerHTML = `<div class="tab-search-empty">No tabs match “${escapeHtml(query)}”</div>`;
      return;
    }

    let list = container.querySelector('.search-results-card .mission-pages');
    if (!list) {
      container.innerHTML = `
        <div class="mission-card search-results-card has-neutral-bar">
          <div class="status-bar"></div>
          <div class="mission-content">
            <div class="mission-top">
              <span class="mission-name">Search results</span>
              <span class="open-tabs-badge"></span>
            </div>
            <div class="mission-pages"></div>
          </div>
        </div>`;
      list = container.querySelector('.mission-pages');
    }
    const badge = container.querySelector('.open-tabs-badge');
    const label = `${matches.length} match${matches.length !== 1 ? 'es' : ''}`;
    if (badge.textContent !== label) badge.textContent = label;

    const counts = new Map();
    for (const tab of matches) counts.set(tab.url, (counts.get(tab.url) || 0) + 1);
    const previous = searchRows.get(list) || new Map();
    const next = new Map();
    const template = document.createElement('template');
    for (const tab of matches) {
      const count = counts.get(tab.url);
      let entry = previous.get(tab.id);
      // Typing reuses the snapshot. After cleanup, check each surviving ID
      // against the fresh title, URL, state and duplicate location.
      if (entry?.tab !== tab || entry.count !== count) {
        const signature = JSON.stringify(chipInputs(tab, count > 1));
        if (entry?.signature === signature && entry.count === count) {
          entry.tab = tab;
        } else {
          template.innerHTML = renderTabChip(tab, tab.host, count, { showDomain: true });
          entry = { tab, count, signature, row: template.content.firstElementChild };
        }
      }
      next.set(tab.id, entry);
    }
    for (const [id, entry] of previous) {
      if (next.get(id) !== entry) entry.row.remove();
    }
    let position = list.firstElementChild;
    for (const { row } of next.values()) {
      if (row !== position) list.insertBefore(row, position);
      position = row.nextElementSibling;
    }
    searchRows.set(list, next);
  }

  let scrollBeforeSearch = null;
  let selectedSearchRow = null;

  function searchRowId(row) {
    return row.dataset.tabId ? `search-tab-${row.dataset.tabId}` : `search-saved-${encodeURIComponent(row.dataset.deferredId)}`;
  }

  function selectSearchRow(row) {
    if (row === selectedSearchRow) return;
    selectedSearchRow?.classList.remove('is-search-current');
    selectedSearchRow = row;
    if (!row) {
      tabSearch.removeAttribute('aria-activedescendant');
      return;
    }
    row.classList.add('is-search-current');
    const target = row.querySelector('.chip-target, .deferred-title');
    target.id = searchRowId(row);
    tabSearch.setAttribute('aria-activedescendant', target.id);
  }

  function syncSearchSelection(step = 0) {
    if (document.activeElement !== tabSearch || !getTabSearchQuery()) return selectSearchRow(null);
    // Saved and open results can both be mounted. Only walk the visible filter.
    const selector = activeFilter === 'saved'
      ? '#deferredList .deferred-item:not(.checked, .removing)'
      : '#openTabsMissions .search-results-card .page-chip[data-tab-id]';
    const rows = [...document.querySelectorAll(selector)];
    if (!rows.length) return selectSearchRow(null);
    // Preserve the selected copy by ID when a sibling closes or the layout changes.
    const id = tabSearch.getAttribute('aria-activedescendant');
    const index = id ? Math.max(0, rows.findIndex(row => searchRowId(row) === id)) : 0;
    const row = rows[(index + step + rows.length) % rows.length];
    selectSearchRow(row);
    if (step) row.scrollIntoView?.({ block: 'nearest' });
  }

  function updateSearch() {
    selectSearchRow(null);
    const searching = Boolean(getTabSearchQuery());
    if (searching && scrollBeforeSearch === null) scrollBeforeSearch = window.scrollY;
    renderOpenTabsView();
    const top = searching ? 0 : scrollBeforeSearch;
    if (top !== null && top !== window.scrollY) window.scrollTo(0, top);
    if (!searching) scrollBeforeSearch = null;
  }

  function clearSearch() {
    tabSearch.value = '';
    updateSearch();
    tabSearch.focus({ preventScroll: true });
  }

  function selectFilter(filter) {
    if (activeFilter === filter) return;
    selectSearchRow(null);
    activeFilter = filter;
    const scope = filter === 'duplicates' ? 'duplicate' : filter;
    tabSearch.setAttribute('aria-label', `Search ${scope} tabs`);
    tabSearch.setAttribute('aria-controls', filter === 'saved' ? 'deferredList' : 'openTabsMissions');
    tabSearch.placeholder = filter === 'saved' ? 'Search saved tabs' : 'Title or URL';
    scrollBeforeSearch = getTabSearchQuery() ? 0 : null;
    renderOpenTabsView();
    // Another dashboard may have saved or archived a page since our last read.
    if (filter === 'saved') void renderDeferredColumn();
    if (window.scrollY) window.scrollTo(0, 0);
  }

  document.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') hideDedupTip();
    if (!document.getElementById('duplicateReviewModal').hidden) {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeDuplicateReview();
      }
      return;
    }
    if (e.key === 'Escape' && e.target === tabSearch && tabSearch.value) {
      e.preventDefault();
      clearSearch();
      return;
    }
    if (e.target === tabSearch && selectedSearchRow && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        syncSearchSelection(e.key === 'ArrowDown' ? 1 : -1);
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        if (e.repeat || !selectedSearchRow.isConnected) return;
        if (activeFilter === 'saved') selectedSearchRow.querySelector('.deferred-title').click();
        else void handleTabAction('focus-tab', selectedSearchRow);
        return;
      }
    }
    if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'k') return;
    if (e.target !== tabSearch && e.target.matches?.('input, textarea, select, [contenteditable="true"]')) return;
    e.preventDefault();
    tabSearch.focus({ preventScroll: true });
    tabSearch.select();
  });

  document.addEventListener('mousedown', (e) => {
    if (!e.target.closest?.('[data-action="focus-tab-search"]')) return;
    e.preventDefault();
    tabSearch.focus({ preventScroll: true });
  });

  tabSearch.addEventListener('input', updateSearch);
  tabSearch.addEventListener('focus', () => {
    syncSearchSelection();
    if (!selectedSearchRow) return;
    const { top, bottom } = selectedSearchRow.getBoundingClientRect();
    if (top < document.querySelector('header').getBoundingClientRect().bottom || bottom > window.innerHeight) {
      selectedSearchRow.scrollIntoView?.({ block: 'nearest' });
    }
  });
  tabSearch.addEventListener('blur', () => selectSearchRow(null));
  document.querySelector('main').addEventListener('pointermove', e => {
    if (!selectedSearchRow || (!e.movementX && !e.movementY)) return;
    const row = e.target.closest('.search-results-card .page-chip, .deferred-item:not(.checked, .removing)');
    if (row) selectSearchRow(row);
  });
  document.querySelector('.tab-filters').addEventListener('click', e => {
    const button = e.target.closest('[data-filter]');
    if (button) selectFilter(button.dataset.filter);
  });

  return {
    getTabSearchQuery, getTabSearchResults, renderTabSearchResults, syncSearchSelection, clearSearch
  };
})();
