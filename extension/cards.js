'use strict';

const expandedDomains = new Set();
const expandedCopyUrls = new Set();

function renderFreeMemoryButton(tabs, action, label, attrs = '') {
  const count = getFreeMemoryCandidates(tabs).length;
  if (count === 0) return '';

  const noun = count === 1 ? 'tab' : 'tabs';
  const description = label(count, noun);
  return `
    <button class="action-btn free-memory" data-action="${action}" ${attrs} aria-label="${description}" title="Free up memory without closing tabs">
      ${ICONS.sleep}
      Sleep ${count}${action === 'free-memory-all' ? `<span class="visually-hidden"> inactive</span> ${noun}` : ''}
    </button>`;
}

function getDomainCardId(domain) {
  return 'domain-' + encodeURIComponent(domain);
}

function getTabStateTone(tab) {
  if (tab.discarded) return 'sleeping';
  if (tab.frozen) return 'frozen';
  return 'live';
}

function getTabStateTitle(tab) {
  if (tab.discarded && tab.freedByTabOut) {
    return 'Freed by Tab Out: this tab is asleep and will reload when selected.';
  }
  if (tab.discarded) {
    return 'Sleeping tab: Chrome has released this tab from memory. It will reload when selected.';
  }
  if (tab.frozen) {
    return 'Frozen tab: Chrome has paused this tab to reduce work.';
  }
  if (tab.active) {
    return 'Live tab: selected in its Chrome window';
  }
  return 'Live background tab: open but not selected in its Chrome window';
}

function renderTabStateBar(tab) {
  const tone = getTabStateTone(tab);
  const title = getTabStateTitle(tab);
  return `<span class="chip-state-bar chip-state-${tone}" title="${escapeHtml(title)}" aria-label="${escapeHtml(title)}"></span>`;
}

// Chrome serves cached icons (or its default icon) from the extension origin.
function localFaviconUrl(pageUrl) {
  try {
    const page = new URL(pageUrl);
    if (page.protocol !== 'https:' && page.protocol !== 'http:') return '';
    const icon = new URL(chrome.runtime.getURL('/_favicon/'));
    icon.searchParams.set('pageUrl', page.href);
    icon.searchParams.set('size', '16');
    return icon.href;
  } catch {
    return '';
  }
}

function renderTabChip(tab, groupDomain, count = 1, { showDomain = false, filtered = false, copyIndex } = {}) {
  const label = cleanTitle(smartTitle(stripTitleNoise(tab.title || ''), tab.url), groupDomain) || tab.url;
  const port = tab.host === 'localhost' ? new URL(tab.url).port : '';
  const classes = [
    'page-chip',
    'clickable',
    count > 1 ? 'chip-has-dupes' : '',
    tab.active ? 'is-active-tab' : '',
    tab.discarded && tab.freedByTabOut ? 'is-freed-tab' : '',
    tab.discarded ? 'is-sleeping-tab' : '',
  ].filter(Boolean).join(' ');
  const faviconUrl = localFaviconUrl(tab.url);
  const inlineCopy = copyIndex !== undefined;
  const copy = (inlineCopy || filtered || showDomain) && count > 1;
  const metadata = [
    showDomain && `<span class="chip-site">${escapeHtml(friendlyDomain(tab.host))}</span>`,
    copy && escapeHtml(tabLocation(tab)),
  ].filter(Boolean);
  const safeUrl = escapeHtml(tab.url);
  const safeTitle = escapeHtml(label);
  const actionTitle = inlineCopy ? `${safeTitle} · ${tabLocation(tab)}` : safeTitle;
  const toggle = count > 1 && (!copy || copyIndex === 0);
  const toggleLabel = `${inlineCopy ? 'Hide' : 'Show'} ${count} copies`;

  return `<div class="${classes}" data-action="focus-tab" data-tab-id="${escapeHtml(tab.id)}" data-tab-url="${safeUrl}"${inlineCopy ? ' data-inline-copy' : ''}>
    <button class="chip-target" type="button" data-preview-title="${escapeHtml(tab.title || '')}">
      <span class="chip-state-stack">
        ${faviconUrl ? `<img class="chip-favicon" src="${escapeHtml(faviconUrl)}" alt="">` : ICONS.tabs}
        ${renderTabStateBar(tab)}
      </span>
      <span class="chip-title-block">
        <span class="chip-text">${port ? `<small>${port}</small> ` : ''}${safeTitle}</span>
        ${metadata.length ? `<span class="chip-domain">${metadata.join(' · ')}</span>` : ''}
      </span>
    </button>
    ${toggle ? `<button class="chip-dupe-badge" type="button" data-action="toggle-copies" aria-expanded="${inlineCopy}" title="${toggleLabel}" aria-label="${toggleLabel} of ${safeTitle}">(${count}x)</button>` : ''}
    <div class="chip-actions">
      <button class="chip-action chip-save" data-action="defer-single-tab" data-tab-url="${safeUrl}" title="Save for later and close" aria-label="Save and close ${actionTitle}">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M17.593 3.322c1.1.128 1.907 1.077 1.907 2.185V21L12 17.25 4.5 21V5.507c0-1.108.806-2.057 1.907-2.185a48.507 48.507 0 0 1 11.186 0Z" /></svg>
      </button>
      <button class="chip-action chip-close" data-action="close-single-tab" data-tab-url="${safeUrl}" title="Close tab" aria-label="Close ${actionTitle}">${ICONS.close}</button>
    </div>
  </div>`;
}

function columnCount() {
  return Number(getComputedStyle(document.documentElement).getPropertyValue('--columns')) || 1;
}

function makeColumns(container) {
  const columns = Array.from({ length: columnCount() }, () => {
    const el = document.createElement('div');
    el.className = 'tab-column';
    return el;
  });
  container.replaceChildren(...columns);
  return columns;
}

const cardSignatures = new WeakMap();
const filteredSlots = new WeakMap();

// Compare render inputs before generating or parsing any markup. Sleep flags can
// change in place. Ignore index shifts unless the row displays a copy location.
function chipInputs(tab, showLocation) {
  return [tab.id, tab.url, tab.title, tab.active, tab.frozen, tab.discarded, tab.freedByTabOut,
    showLocation ? tabLocation(tab) : null];
}

function cardSignature(group, filtered) {
  return JSON.stringify([group.label, group.tabs.map(tab => [
    ...chipInputs(tab, filtered || expandedCopyUrls.has(tab.url)), canFreeMemoryFromTab(tab),
  ])]);
}

function renderDomainCards(container, tabs) {
  const filtered = activeFilter !== 'open';
  const included = filtered ? new Set(tabs) : null;
  const groups = filtered
    ? domainGroups.map(group => ({ ...group, tabs: group.tabs.filter(tab => included.has(tab)) }))
      .filter(group => group.tabs.length)
    : [...domainGroups];

  // Reuse unaffected cards. Only rebuild columns on a view or breakpoint change.
  const reuse = container.dataset.layout === activeFilter && container.children.length === columnCount();
  const columns = reuse ? [...container.children] : makeColumns(container);
  container.dataset.layout = activeFilter;
  // Each filtered grid gets compact initial columns, then appends new matches.
  // Removing a domain must not shuffle the surviving cards between columns.
  let slots = cardSlots;
  if (filtered) {
    slots = filteredSlots.get(columns[0]) || new Map();
    for (const { domain } of groups) {
      if (!slots.has(domain)) slots.set(domain, slots.size);
    }
    filteredSlots.set(columns[0], slots);
  }
  groups.sort((a, b) => slots.get(a.domain) - slots.get(b.domain));
  const cards = new Map([...container.querySelectorAll('.domain-card')].map(card => [card.dataset.domainId, card]));
  const visibleKeys = new Set(groups.map(group => getDomainCardId(group.domain)));
  for (const [key, card] of cards) {
    if (!visibleKeys.has(key)) card.remove();
  }
  const template = document.createElement('template');
  const previousCards = new Map();
  groups.forEach(group => {
    const key = getDomainCardId(group.domain);
    const slot = slots.get(group.domain);
    const column = columns[slot % columns.length];
    let card = cards.get(key);
    const signature = cardSignature(group, filtered);
    if (!card || cardSignatures.get(card) !== signature) {
      template.innerHTML = renderDomainCard(group, !filtered && expandedDomains.has(key), filtered);
      const next = template.content.firstElementChild;
      if (card) {
        card.className = next.className;
        card.replaceChildren(...next.childNodes);
      } else {
        card = next;
      }
      cardSignatures.set(card, signature);
    }
    // Undo can restore a domain between two surviving cards.
    const previous = previousCards.get(column);
    const position = previous ? previous.nextElementSibling : column.firstElementChild;
    if (position !== card) column.insertBefore(card, position);
    previousCards.set(column, card);
  });
}

function updateTabChipState(chip, tab) {
  if (!chip || !tab) return;

  chip.classList.toggle('is-active-tab', Boolean(tab.active));
  chip.classList.toggle('is-freed-tab', Boolean(tab.discarded && tab.freedByTabOut));
  chip.classList.toggle('is-sleeping-tab', Boolean(tab.discarded));

  const bar = chip.querySelector('.chip-state-bar');
  if (!bar) return;

  const tone = getTabStateTone(tab);
  const title = getTabStateTitle(tab);
  bar.className = `chip-state-bar chip-state-${tone}`;
  bar.title = title;
  bar.setAttribute('aria-label', title);
}

function updateVisibleTabStates() {
  const tabsById = new Map(openTabs.map(tab => [String(tab.id), tab]));
  document.querySelectorAll('.page-chip[data-tab-id]').forEach(chip => {
    const tab = tabsById.get(chip.dataset.tabId);
    if (tab) updateTabChipState(chip, tab);
  });
}

function updateDomainFreeMemoryButton(group) {
  const stableId = getDomainCardId(group.domain);
  const card = document.querySelector(`.mission-card[data-domain-id="${stableId}"]`);
  const actions = card && card.querySelector('.actions');
  if (!actions) return;

  const nextHtml = renderFreeMemoryButton(
    group.tabs,
    'free-memory-domain',
    (count, noun) => `Sleep ${count} ${noun}`,
    `data-domain-id="${stableId}"`
  ).trim();
  const existing = actions.querySelector('.action-btn.free-memory[data-action="free-memory-domain"]');

  if (existing && nextHtml) {
    existing.outerHTML = nextHtml;
  } else if (existing) {
    existing.remove();
  } else if (nextHtml) {
    actions.insertAdjacentHTML('afterbegin', nextHtml);
  }
  cardSignatures.set(card, cardSignature(group, false));
}

function refreshSleepActionUi(membershipChanged) {
  if (membershipChanged || activeFilter !== 'open' || getTabSearchQuery()) {
    renderOpenTabsView();
    return;
  }
  updateVisibleTabStates();
  renderOpenTabsSectionCount();
  domainGroups.forEach(updateDomainFreeMemoryButton);
}

function renderCopies(copies, domain) {
  if (!expandedCopyUrls.has(copies[0].url)) return renderTabChip(copies[0], domain, copies.length);
  return copies.map((tab, copyIndex) => renderTabChip(tab, domain, copies.length, { copyIndex })).join('');
}

document.getElementById('openTabsMissions').addEventListener('click', event => {
  const toggle = event.target.closest('[data-action="toggle-copies"]');
  if (!toggle) return;
  const row = toggle.closest('.chip-copies');
  const url = toggle.closest('.page-chip').dataset.tabUrl;
  const domainId = row.closest('.domain-card').dataset.domainId;
  const group = domainGroups.find(group => getDomainCardId(group.domain) === domainId);
  const copies = group?.tabs.filter(tab => tab.url === url);
  if (!copies || copies.length < 2) return;

  if (expandedCopyUrls.has(url)) expandedCopyUrls.delete(url);
  else expandedCopyUrls.add(url);
  row.innerHTML = renderCopies(copies, group.domain);
  cardSignatures.set(row.closest('.domain-card'), cardSignature(group, false));
  row.querySelector('.chip-dupe-badge').focus({ preventScroll: true });
});

function buildOverflowChips(hiddenTabs, renderRow, expanded) {
  const hiddenChips = hiddenTabs.map(renderRow).join('');
  return `
    <div class="page-chips-overflow">${hiddenChips}</div>
    <button class="page-chip page-chip-overflow clickable" data-action="${expanded ? 'collapse' : 'expand'}-chips" aria-expanded="${expanded}" type="button">
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
      <span class="chip-text">${expanded ? 'Show less' : `Show ${hiddenTabs.length} more`}</span>
    </button>`;
}


/* ----------------------------------------------------------------
   DOMAIN CARD RENDERER
   ---------------------------------------------------------------- */

/**
 * renderDomainCard(group, expanded, filtered)
 *
 * Builds the HTML for one domain group card.
 * group = { domain: string, tabs: [{ url, title, id, windowId, active }] }
 */
function renderDomainCard(group, expanded = false, filtered = false) {
  const { tabs, domain } = group;
  const label = escapeHtml(domain === '__landing-pages__' ? 'Homepages' : group.label || friendlyDomain(domain));
  const stableId = getDomainCardId(domain);

  // The default view groups exact URLs. Filtered views act on individual tabs.
  const duplicates = new Map(getDuplicateTabGroups(tabs).map(group => [group.url, group.tabs]));
  const dupeUrls = [...duplicates.keys()];
  const rows = filtered ? tabs : tabs.filter(tab => !duplicates.has(tab.url) || duplicates.get(tab.url)[0] === tab);
  const renderRow = tab => {
    const copies = duplicates.get(tab.url);
    if (filtered || !copies) return renderTabChip(tab, domain, copies?.length, { filtered });
    // A group of copies occupies one slot, even in an expanded card's overflow.
    return `<div class="chip-copies">${renderCopies(copies, domain)}</div>`;
  };
  const limit = filtered ? rows.length : 6;
  const pageChips = rows.slice(0, limit).map(renderRow).join('');
  const overflow = rows.length > limit ? buildOverflowChips(rows.slice(limit), renderRow, expanded) : '';

  let actions = '';
  if (!filtered) {
    const sleep = renderFreeMemoryButton(
      tabs,
      'free-memory-domain',
      (count, noun) => `Sleep ${count} ${noun}`,
      `data-domain-id="${stableId}"`
    );
    let dedup = '';
    if (dupeUrls.length) {
      const extras = tabs.length - rows.length;
      const action = `Close ${extras} duplicate${extras === 1 ? '' : 's'}`;
      const tipId = `${stableId}-dedup-tip`;
      dedup = `<span class="dedup-control">
        <button class="action-btn deduplicate" data-action="dedup-keep-one" data-dupe-urls="${dupeUrls.map(encodeURIComponent).join(',')}" aria-label="${action} in ${label}" aria-describedby="${tipId}">
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <rect x="8" y="8" width="14" height="14" rx="2"/><path d="M4 16a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2m-3.5 8.5 5 5m0-5-5 5"/>
          </svg>${extras}
        </button>
        <span class="dedup-tooltip" id="${tipId}" role="tooltip" hidden>
          <strong aria-hidden="true">${action}</strong>
          and keep one copy of each page
        </span>
      </span>`;
    }
    actions = `<div class="actions">${dedup}${sleep}</div>`;
  }

  return `
    <div class="mission-card domain-card ${dupeUrls.length ? 'has-amber-bar' : 'has-neutral-bar'}" data-domain-id="${stableId}"${filtered ? ' data-filtered' : ''}${expanded ? ' data-expanded' : ''}>
      <div class="mission-content">
        <div class="mission-top">
          <span class="mission-name" title="${label}">${label}</span>
          <span class="open-tabs-badge"><span class="mission-page-count">${tabs.length}</span><span class="visually-hidden"> tab${tabs.length === 1 ? '' : 's'} open</span></span>
          ${actions}
        </div>
        <div class="mission-pages">${pageChips}${overflow}</div>
      </div>
    </div>`;
}

let dedupTip = null;

function positionDedupTip() {
  if (!dedupTip?.isConnected) return;
  const header = dedupTip.closest('.mission-top').getBoundingClientRect();
  dedupTip.classList.toggle('above', header.bottom + dedupTip.offsetHeight + 8 > window.innerHeight);
}

function hideDedupTip() {
  if (!dedupTip) return;
  dedupTip.hidden = true;
  dedupTip.classList.remove('above');
  dedupTip = null;
}

const missions = document.getElementById('openTabsMissions');
function showDedupTip(event) {
  const control = event.target.closest('.dedup-control');
  if (!control || control.contains(event.relatedTarget) || event.pointerType === 'touch') return;
  hideDedupTip();
  dedupTip = control.querySelector('.dedup-tooltip');
  dedupTip.hidden = false;
  positionDedupTip();
}

missions.addEventListener('pointerover', showDedupTip);
missions.addEventListener('focusin', showDedupTip);
missions.addEventListener('pointerout', event => {
  const control = dedupTip?.parentElement;
  if (control?.contains(event.target) && !control.contains(event.relatedTarget) && !control.matches(':focus-within')) hideDedupTip();
});
missions.addEventListener('focusout', event => {
  if (dedupTip?.parentElement.contains(event.target)) hideDedupTip();
});
window.addEventListener('scroll', positionDedupTip, { passive: true });
window.addEventListener('resize', positionDedupTip);

function toggleOverflow(action, actionEl) {
  const card = actionEl.closest('.domain-card');
  const expanded = action === 'expand-chips';
  if (expanded) expandedDomains.add(card.dataset.domainId);
  else expandedDomains.delete(card.dataset.domainId);
  card.toggleAttribute('data-expanded', expanded);
  actionEl.setAttribute('aria-expanded', String(expanded));
  actionEl.dataset.action = expanded ? 'collapse-chips' : 'expand-chips';
  const count = card.querySelector('.page-chips-overflow').childElementCount;
  actionEl.querySelector('.chip-text').textContent = expanded ? 'Show less' : `Show ${count} more`;
}
