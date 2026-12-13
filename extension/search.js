'use strict';

const tabSearch = document.getElementById('tabSearch');

const {
  getTabSearchQuery, getTabSearchResults, highlightSearch, renderTabSearchResults, syncSearchSelection, clearSearch
} = (() => {
  function getTabSearchQuery() {
    return tabSearch.value.trim();
  }

  function getTabSearchTerms(query = getTabSearchQuery()) {
    return query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  }

  // A fresh Chrome or saved-list snapshot gives each tab a new identity.
  const searchFields = new WeakMap();

  function getSearchFields(tab) {
    if (!searchFields.has(tab)) {
      const url = tab.url || '';
      let parsed;
      try { parsed = new URL(url); } catch {}
      searchFields.set(tab, {
        title: tab.title && tab.title !== url ? tab.title.trim().toLocaleLowerCase() : '',
        domain: parsed?.hostname.toLocaleLowerCase() || '',
        path: parsed?.protocol === 'https:' || parsed?.protocol === 'http:' ? parsed.pathname : '',
        url: url.toLocaleLowerCase(),
      });
    }
    return searchFields.get(tab);
  }

  // Remember switches made since the last Chrome snapshot, without changing
  // the review queue, reordering a live search, or persisting browsing history.
  const activations = new WeakMap();
  chrome.tabs.onActivated?.addListener(({ tabId }) => {
    const tab = openTabs.find(item => item.id === tabId);
    if (tab) activations.set(tab, Date.now());
  });

  function getTabSearchResults(query, tabs, { preferRecent = false } = {}) {
    const terms = getTabSearchTerms(query);
    if (!terms.length) return [];
    const now = Date.now();
    const phrase = terms.join(' ');
    const uniqueTerms = [...new Set(terms)];
    const matches = [];
    nextTab: for (const tab of tabs) {
      const { title, domain, url } = getSearchFields(tab);
      let titleHits = 0;
      let domainHits = 0;
      for (const term of uniqueTerms) {
        if (title.includes(term)) titleHits++;
        else if (domain.includes(term)) domainHits++;
        else if (!url.includes(term)) continue nextTab;
      }
      const visited = preferRecent ? activations.get(tab) ?? tab.lastAccessed : 0;
      const recent = Number.isFinite(visited) && visited > 0 && visited <= now ? visited : 0;
      matches.push({ tab, exact: title === phrase, titleHits, domainHits, recent });
    }
    // Relevance always wins. Equal or missing timestamps keep source order.
    matches.sort((a, b) => b.exact - a.exact || b.titleHits - a.titleHits ||
      b.domainHits - a.domainHits || b.recent - a.recent);
    return matches.map(match => match.tab);
  }

  // Paint ranges on existing text nodes so typing never replaces links, changes
  // accessible names or parses query text as HTML.
  function highlightSearch(root, selector, query) {
    if (!globalThis.CSS?.highlights) return;
    CSS.highlights.delete('tab-match');
    const terms = getTabSearchTerms(query);
    if (!terms.length || !root.querySelector(selector)) return;
    const matches = new Highlight();
    const patterns = [...new Set(terms)].map(term =>
      new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu'));
    for (const element of root.querySelectorAll(selector)) {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        for (const pattern of patterns) {
          for (const match of node.data.matchAll(pattern)) {
            matches.add(new StaticRange({
              startContainer: node, startOffset: match.index,
              endContainer: node, endOffset: match.index + match[0].length,
            }));
          }
        }
      }
    }
    if (matches.size) CSS.highlights.set('tab-match', matches);
  }

  // A compact label such as "PR #248" can hide the matching URL path.
  // Reuse the site line and never surface credentials, query strings or fragments.
  function searchSiteLabel(entry, terms) {
    const { tab, label, site } = entry;
    const hidden = terms.filter(term => !label.includes(term) && !site.toLocaleLowerCase().includes(term));
    if (!hidden.length) return site;
    const { domain, path } = getSearchFields(tab);
    const address = domain + path;
    const lower = address.toLocaleLowerCase();
    const term = hidden.find(word => !domain.includes(word) && lower.includes(word));
    if (!term) return hidden.some(word => domain.includes(word)) ? domain : site;
    if (address.length <= 28) return address;
    const index = lower.indexOf(term);
    const start = index < 14 ? 0 : Math.max(index - 8, address.lastIndexOf('/', index));
    const end = index + term.length + 12;
    return (start ? '…' : '') + address.slice(start, end) + (end < address.length ? '…' : '');
  }

  const searchRows = new WeakMap();

  function renderTabSearchResults(container, query, tabs) {
    const matches = getTabSearchResults(query, tabs, { preferRecent: true });
    if (!matches.length) {
      container.innerHTML = '<div class="tab-search-empty">No matching tabs</div>';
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

    const terms = getTabSearchTerms(query);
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
          const row = template.content.firstElementChild;
          const siteNode = row.querySelector('.chip-site');
          const label = row.querySelector('.chip-text').textContent.toLocaleLowerCase();
          entry = { tab, count, signature, row, label, siteNode, site: siteNode.textContent };
        }
      }
      const site = searchSiteLabel(entry, terms);
      if (entry.siteNode.textContent !== site) entry.siteNode.textContent = site;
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
    if (row.dataset.reviewRowId) return `search-review-${row.dataset.reviewRowId}`;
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
    const target = row.querySelector('.chip-target, .deferred-title, .review-tab-title');
    target.id = searchRowId(row);
    tabSearch.setAttribute('aria-activedescendant', target.id);
  }

  function syncSearchSelection(step = 0) {
    if (document.activeElement !== tabSearch || !getTabSearchQuery()) return selectSearchRow(null);
    // Inactive views can stay mounted. Only walk the visible filter.
    const selector = {
      saved: '#deferredList .deferred-item:not(.checked, .removing)',
      review: '#reviewPanel .review-tab',
    }[activeFilter] || '#openTabsMissions .search-results-card .page-chip[data-tab-id]';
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
    const controls = { saved: 'deferredList', review: 'reviewPanel' };
    const prompts = { saved: 'Search saved tabs', review: 'Search suggestions' };
    tabSearch.setAttribute('aria-label', prompts[filter] || `Search ${scope} tabs`);
    tabSearch.setAttribute('aria-controls', controls[filter] || 'openTabsMissions');
    tabSearch.placeholder = prompts[filter] || 'Search tabs';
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
        if (activeFilter === 'review') selectedSearchRow.querySelector('.review-tab-title').click();
        else if (activeFilter === 'saved') selectedSearchRow.querySelector('.deferred-title').click();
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
    const row = e.target.closest('.search-results-card .page-chip, .deferred-item:not(.checked, .removing), #reviewPanel .review-tab');
    if (row) selectSearchRow(row);
  });
  document.querySelector('.tab-filters').addEventListener('click', e => {
    const button = e.target.closest('[data-filter]');
    if (button) selectFilter(button.dataset.filter);
  });

  return {
    getTabSearchQuery, getTabSearchResults, highlightSearch, renderTabSearchResults, syncSearchSelection, clearSearch
  };
})();
