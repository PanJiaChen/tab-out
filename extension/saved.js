'use strict';

const {
  updateSavedTabs, saveTabForLater, renderDeferredColumn, renderSavedView, handleSavedClick,
  getActiveSavedTabs
} = (() => {
  let savedTabs = { active: [], archived: [] };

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
  async function saveTabForLater(tab, retrySavedId) {
    return updateSavedTabs(deferred => {
      const existing = deferred.find(item => item.url === tab.url && !item.completed && !item.dismissed);
      if (existing) {
        // A second dashboard can save another copy before the first one clicks Undo.
        if (existing.id !== retrySavedId) delete existing.singleSave;
        return { item: existing, created: false };
      }
      const item = {
        id:        crypto.randomUUID(),
        url:       tab.url,
        title:     tab.title || tab.url,
        savedAt:   new Date().toISOString(),
        singleSave: true,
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
      const groups = groupTabs(items.map((item, rank) => ({ ...item, rank, host: getTabHost(item.url) || 'other' })));
      // Keep Saved grouped, with the best result in the first card.
      if (query) groups.sort((a, b) => a.tabs[0].rank - b.tabs[0].rank);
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
    highlightSearch(list, '.deferred-title, .deferred-meta span:first-child', query);
    if (!query) renderArchiveList();
    syncSearchSelection();
  }

  function renderArchiveList() {
    if (!document.getElementById('archiveToggle').classList.contains('open')) return;
    const query = document.getElementById('archiveSearch').value.trim();
    const items = query ? getTabSearchResults(query, savedTabs.archived) : savedTabs.archived;
    const list = document.getElementById('archiveList');
    list.innerHTML = items.map(renderArchiveItem).join('') || '<div class="deferred-empty">No results</div>';
    highlightSearch(list, '.archive-item-title', query);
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

  async function handleSavedClick(action, actionEl) {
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
  }

  document.getElementById('archiveToggle').addEventListener('click', e => {
    const expanded = e.currentTarget.classList.toggle('open');
    e.currentTarget.setAttribute('aria-expanded', String(expanded));
    document.getElementById('archiveBody').style.display = expanded ? 'block' : 'none';
    if (expanded) renderArchiveList();
    else globalThis.CSS?.highlights?.delete('tab-match');
  });

  document.getElementById('archiveSearch').addEventListener('input', renderArchiveList);

  function getActiveSavedTabs() {
    return savedTabs.active;
  }

  return {
    updateSavedTabs, saveTabForLater, renderDeferredColumn, renderSavedView, handleSavedClick,
    getActiveSavedTabs
  };
})();
