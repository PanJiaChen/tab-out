import { afterEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, within } from '@testing-library/dom';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { URL } from 'node:url';
import { setImmediate as nextTurn } from 'node:timers/promises';

const indexPath = new URL('../extension/index.html', import.meta.url);
const appPath = new URL('../extension/app.js', import.meta.url);
const extensionUrl = 'chrome-extension://tab-out-test/index.html';
const gib = 1024 ** 3;
const reviewNow = new Date('2026-09-06T12:00:00Z');

function staleTab(id, overrides = {}) {
  return tab({ id, url: `https://review.test/page-${id}`, title: `Review page ${id}`, index: id - 1,
    lastAccessed: reviewNow.getTime() - 20 * 86400000, ...overrides });
}

function expandReview(document, label = 'Review Test') {
  const queue = within(document.body).getByRole('region', { name: /needs review/i });
  const show = within(queue).queryByRole('button', { name: 'Show Needs review' });
  if (show) fireEvent.click(show);
  fireEvent.click(within(document.body).getByRole('button', { name: `Review ${label}` }));
}

async function actOnReview(document, id, action) {
  fireEvent.click(within(document.querySelector(`[data-review-row-id="${id}"]`)).getByRole('button', { name: action }));
  await flushAsyncWork();
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function flushAsyncWork() {
  await nextTurn();
}

function tab(overrides) {
  return {
    id: overrides.id,
    url: overrides.url,
    title: overrides.title || overrides.url,
    windowId: overrides.windowId || 1,
    active: false,
    audible: false,
    pinned: false,
    discarded: false,
    frozen: false,
    autoDiscardable: true,
    ...overrides,
  };
}

async function loadDashboard({ tabs: initialTabs, deferred = [] }) {
  const html = await readFile(indexPath, 'utf8');
  const scopeSource = await readFile(new URL('tab-scope.js', appPath), 'utf8');
  const appSource = await readFile(appPath, 'utf8');
  const dom = new JSDOM(html, {
    url: extensionUrl,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });

  dom.window.setTimeout = globalThis.setTimeout;
  dom.window.clearTimeout = globalThis.clearTimeout;
  dom.window.Date = Date;
  const audioContext = vi.fn(() => {
    throw new Error('AudioContext invocation captured by test');
  });
  dom.window.AudioContext = audioContext;

  let tabs = initialTabs.map(item => ({ ...item }));
  let nextTabId = Math.max(0, ...tabs.map(item => item.id)) + 1;
  const storage = { deferred: structuredClone(deferred) };
  const tabListeners = {};
  const tabEvents = Object.fromEntries(['onUpdated', 'onCreated', 'onRemoved', 'onReplaced', 'onMoved', 'onAttached']
    .map(name => [name, { addListener: listener => { tabListeners[name] = listener; } }]));
  const chrome = {
    runtime: { id: 'tab-out-test', getURL: path => new URL(path, extensionUrl).href },
    tabs: {
      ...tabEvents,
      query: vi.fn(async ({ audible, muted } = {}) => tabs.filter(item =>
        (audible === undefined || Boolean(item.audible) === audible) &&
        (muted === undefined || Boolean(item.mutedInfo?.muted) === muted)
      ).map(item => ({ ...item }))),
      get: vi.fn(async id => {
        const current = tabs.find(item => item.id === id);
        if (!current) throw new Error('No tab with that ID');
        return { ...current };
      }),
      discard: vi.fn(async () => {}),
      remove: vi.fn(async tabIds => {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        tabs = tabs.filter(item => !ids.includes(item.id));
      }),
      update: vi.fn(async (id, patch) => {
        const current = tabs.find(item => item.id === id);
        if (patch.active) tabs.filter(item => item.windowId === current.windowId).forEach(item => { item.active = false; });
        Object.assign(current, patch);
        return { ...current };
      }),
      create: vi.fn(async options => {
        const created = tab({ id: nextTabId++, ...options, title: options.url, lastAccessed: Date.now() });
        tabs.push(created);
        return { ...created };
      }),
    },
    windows: {
      getCurrent: vi.fn(async () => ({ id: 1 })),
      get: vi.fn(async id => ({ id })),
      update: vi.fn(async () => {}),
    },
    storage: {
      local: {
        get: vi.fn(async key => structuredClone({ [key]: storage[key] || [] })),
        set: vi.fn(async patch => Object.assign(storage, structuredClone(patch))),
      },
    },
    system: {
      memory: {
        getInfo: vi.fn(callback => {
          const info = {
            capacity: 16 * gib,
            availableCapacity: 4 * gib,
          };
          if (typeof callback === 'function') {
            callback(info);
            return undefined;
          }
          return Promise.resolve(info);
        }),
      },
    },
  };

  dom.window.chrome = chrome;
  dom.window.console = console;
  dom.window.eval(scopeSource + '\n' + appSource);
  await flushAsyncWork();

  return {
    audioContext,
    chrome,
    storage,
    tabListeners,
    document: dom.window.document,
    setTabs(nextTabs) {
      tabs = nextTabs.map(item => ({ ...item }));
    },
  };
}

describe('cleanup and dashboard consistency', () => {
  const url = 'https://work.test/article';
  const first = tab({ id: 1, url, title: 'First' });
  const second = tab({ id: 2, url, title: 'Second', windowId: 2 });

  test.each([
    ['the kept copy closed', [second]],
    ['the kept copy navigated', [{ ...first, url: url + '/new' }, second]],
    ['the kept copy is navigating', [{ ...first, pendingUrl: url + '/new' }, second]],
    ['the selected copy navigated', [first, { ...second, url: url + '/new' }]],
    ['the selected copy closed', [first]],
  ])('rechecks both copies before closing a duplicate when %s', async (_, current) => {
    const { chrome, document, setTabs, audioContext } = await loadDashboard({ tabs: [first, second] });
    fireEvent.click(document.querySelector('[data-filter="duplicates"]'));
    fireEvent.click(document.querySelector('[data-action="dedup-all-keep-one"]'));
    await flushAsyncWork();
    setTabs(current);
    fireEvent.click(document.querySelector('[data-action="close-duplicate-tab"][data-tab-id="2"]'));
    await flushAsyncWork();

    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(audioContext).not.toHaveBeenCalled();
    expect(document.getElementById('statTabs').textContent).toBe(String(current.length));
    if (current.length === 1) {
      expect(document.getElementById('duplicateReviewModal').hidden).toBe(true);
      expect(document.querySelector('.chip-dupe-badge')).toBeNull();
    }
  });

  test('group cleanup keeps the remaining live copy and skips a newly opened copy', async () => {
    const { chrome, document, setTabs } = await loadDashboard({ tabs: [first, second] });
    setTabs([second, { ...first, id: 3 }]);
    fireEvent.click(document.querySelector('[data-action="dedup-keep-one"]'));
    await flushAsyncWork();
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(document.querySelector('.chip-dupe-badge').textContent).toBe('(2x)');
  });

  test('group cleanup keeps the active copy and updates every count', async () => {
    const { chrome, document } = await loadDashboard({ tabs: [first, { ...second, active: true }] });
    fireEvent.click(document.querySelector('[data-action="dedup-keep-one"]'));
    await flushAsyncWork();
    expect(chrome.tabs.remove).toHaveBeenCalledExactlyOnceWith([1]);
    expect(document.getElementById('statTabs').textContent).toBe('1');
    expect(document.querySelector('.mission-page-count').textContent).toBe('1');
    expect(document.querySelector('.page-chip').dataset.tabId).toBe('2');
    expect(document.querySelector('[data-action="dedup-all-keep-one"]')).toBeNull();
  });

  test.each(['.chip-close', '.chip-save'])('%s on a grouped URL leaves the other copy visible, including after search', async button => {
    vi.useFakeTimers();
    const { document, chrome } = await loadDashboard({ tabs: [first, second] });
    fireEvent.click(document.querySelector(button));
    await flushAsyncWork();
    vi.advanceTimersByTime(600);
    expect(chrome.tabs.remove).toHaveBeenCalledExactlyOnceWith(1);
    expect(document.querySelector('.domain-card .page-chip')?.dataset.tabId).toBe('2');
    expect(document.querySelector('.missions-empty-state')).toBeNull();
    fireEvent.input(document.getElementById('tabSearch'), { target: { value: 'work' } });
    fireEvent.click(document.querySelector('[data-action="clear-tab-search"]'));
    expect(document.querySelector('.domain-card .page-chip')?.dataset.tabId).toBe('2');
    expect(document.querySelector('.chip-dupe-badge')).toBeNull();
    expect(document.querySelector('.open-tabs-badge').textContent).toContain('1 tab open');
    expect(document.getElementById('statTabs').textContent).toBe('1');
    fireEvent.click(document.querySelector('.chip-close'));
    await flushAsyncWork();
    vi.advanceTimersByTime(600);
    expect(document.querySelector('.domain-card')).toBeNull();
    expect(document.getElementById('statTabs').textContent).toBe('0');
    expect(document.querySelector('.missions-empty-state')).toBeTruthy();
  });

  test.each(['.chip-close', '.chip-save'])('%s never substitutes a different same-URL tab for a stale grouped row', async button => {
    const { chrome, document, setTabs } = await loadDashboard({ tabs: [first, second] });
    setTabs([second]);
    fireEvent.click(document.querySelector(button));
    await flushAsyncWork();
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(chrome.storage.local.set).not.toHaveBeenCalled();
    expect(document.querySelector('.domain-card .page-chip').dataset.tabId).toBe('2');
  });

  test('sleep targets only the chosen domain even if dots and hyphens coincide', async () => {
    const { chrome, document } = await loadDashboard({
      tabs: [tab({ id: 1, url: 'https://a.b.com/' }), tab({ id: 2, url: 'https://a-b.com/' })],
    });
    const [left, right] = document.querySelectorAll('.domain-card');
    fireEvent.click(right.querySelector('[data-action="free-memory-domain"]'));
    await flushAsyncWork();
    expect(chrome.tabs.discard).toHaveBeenCalledExactlyOnceWith(2);
    expect(left.querySelector('.free-memory')).toBeTruthy();
    expect(right.querySelector('.free-memory')).toBeNull();
    expect(right.querySelector('.is-sleeping-tab')).toBeTruthy();
  });

  test('domain sleep skips a tab that has since left the group', async () => {
    const { chrome, document, setTabs } = await loadDashboard({ tabs: [first] });
    setTabs([{ ...first, url: 'https://unrelated.test/' }]);
    fireEvent.click(document.querySelector('[data-action="free-memory-domain"]'));
    await flushAsyncWork();
    expect(chrome.tabs.discard).not.toHaveBeenCalled();
    expect(document.querySelector('.page-chip').dataset.tabUrl).toBe('https://unrelated.test/');
  });

  test.each(['free-memory-all', 'free-memory-domain'])('%s only sleeps tabs eligible when the button was shown', async action => {
    const { chrome, document, setTabs } = await loadDashboard({ tabs: [first, { ...second, pinned: true }] });
    const button = document.querySelector(`[data-action="${action}"]`);
    expect(button.textContent).toContain('Sleep 1');
    setTabs([first, second, { ...first, id: 3 }, { ...first, id: 4, url: 'https://new.test/' }]);
    fireEvent.click(button);
    await flushAsyncWork();
    expect(chrome.tabs.discard.mock.calls).toEqual([[first.id]]);
    expect(document.querySelector('[data-filter="sleeping"] .num').textContent).toBe('1');
    expect(document.querySelector('[data-action="free-memory-all"]').textContent).toContain('Sleep 3');
  });

  test('rechecks each tab before discarding when it navigates while queued', async () => {
    const nextPage = 'https://other.test/notes';
    const { chrome, document, setTabs } = await loadDashboard({ tabs: [first, second] });
    chrome.tabs.discard.mockImplementationOnce(async () => {
      setTabs([{ ...first, discarded: true }, { ...second, url: nextPage }]);
    });
    fireEvent.click(document.querySelector('[data-action="free-memory-domain"]'));
    await flushAsyncWork();
    expect(chrome.tabs.discard.mock.calls).toEqual([[1]]);
    expect(document.querySelector('.page-chip[data-tab-id="2"]').dataset.tabUrl).toBe(nextPage);
    expect(document.querySelector('.page-chip[data-tab-id="2"]').classList.contains('is-sleeping-tab')).toBe(false);
  });

  test('follows the replacement ID returned by Chrome when sleeping and then closing a tab', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const source = staleTab(1);
    const replacement = { ...source, id: 42, discarded: true };
    const { chrome, document, setTabs } = await loadDashboard({ tabs: [source] });
    chrome.tabs.discard.mockImplementationOnce(async () => {
      setTabs([replacement]);
      return replacement;
    });
    fireEvent.click(document.querySelector('[data-action="free-memory-domain"]'));
    await flushAsyncWork();
    expect(document.querySelector('.page-chip.is-freed-tab')?.dataset.tabId).toBe('42');
    expandReview(document);
    expect(document.querySelector('.review-tab').dataset.reviewRowId).toBe('42');
    fireEvent.input(document.getElementById('tabSearch'), { target: { value: 'review' } });
    expect(document.querySelector('.search-results-card .is-sleeping-tab').dataset.tabId).toBe('42');
    fireEvent.click(document.querySelector('[data-action="clear-tab-search"]'));
    vi.advanceTimersByTime(6025);
    expect(document.querySelector('.is-freed-tab')).toBeNull();
    fireEvent.click(document.querySelector('.chip-close'));
    await flushAsyncWork();
    expect(chrome.tabs.remove).toHaveBeenCalledExactlyOnceWith(42);
    expect(document.getElementById('statTabs').textContent).toBe('0');
  });

  test('closing extra dashboards refreshes other changed cards as well as the footer', async () => {
    const dashboards = [tab({ id: 3, url: extensionUrl, active: true }), tab({ id: 4, url: extensionUrl })];
    const { document, setTabs } = await loadDashboard({ tabs: [first, second, ...dashboards] });
    setTabs([second, ...dashboards]);
    fireEvent.click(document.querySelector('[data-action="close-tabout-dupes"]'));
    await flushAsyncWork();
    expect(document.querySelector('.page-chip').dataset.tabId).toBe('2');
    expect(document.querySelector('[data-action="dedup-keep-one"]')).toBeNull();
    expect(document.getElementById('statTabs').textContent).toBe('1');
  });

  test('successive closes keep expanded rows visible and unrelated cards intact', async () => {
    const tabs = Array.from({ length: 11 }, (_, i) => tab({ id: i + 1, url: url + '/' + i }));
    const other = tab({ id: 12, url: 'https://other.test/' });
    const { document } = await loadDashboard({ tabs: [...tabs, other] });
    const otherChip = document.querySelector('[data-tab-id="12"]');
    fireEvent.click(document.querySelector('[data-action="expand-chips"]'));
    for (const id of [11, 10]) {
      fireEvent.click(document.querySelector(`[data-tab-id="${id}"] .chip-close`));
      await flushAsyncWork();
      expect(document.querySelector('[data-action="expand-chips"]')).toBeNull();
      expect(document.querySelector('[data-tab-id="12"]')).toBe(otherChip);
    }
  });

  test('a late response to an earlier close cannot bring back a closed row', async () => {
    const { chrome, document } = await loadDashboard({ tabs: [first, { ...second, url: url + '/other' }] });
    let finishFirstQuery;
    const query = chrome.tabs.query.getMockImplementation();
    chrome.tabs.query.mockImplementationOnce(async () => {
      const snapshot = await query();
      return new Promise(resolve => { finishFirstQuery = () => resolve(snapshot); });
    });
    fireEvent.click(document.querySelector('[data-tab-id="1"] .chip-close'));
    await flushAsyncWork();
    fireEvent.click(document.querySelector('[data-tab-id="2"] .chip-close'));
    await flushAsyncWork();
    finishFirstQuery();
    await flushAsyncWork();
    expect(document.querySelectorAll('.domain-card').length).toBe(0);
    expect(document.getElementById('statTabs').textContent).toBe('0');
  });

  test.each(['free-memory-all', 'free-memory-domain'])('%s survives search, including overflow and feedback expiry', async action => {
    vi.useFakeTimers();
    const tabs = Array.from({ length: 10 }, (_, i) => tab({ id: i + 1, url: url + '/' + i }));
    const { document } = await loadDashboard({ tabs });
    fireEvent.click(document.querySelector(`[data-action="${action}"]`));
    await flushAsyncWork();
    const search = document.getElementById('tabSearch');
    for (const feedback of [true, false]) {
      fireEvent.input(search, { target: { value: 'work.test' } });
      fireEvent.click(document.querySelector('[data-action="clear-tab-search"]'));
      expect(document.querySelectorAll('.domain-card .is-sleeping-tab')).toHaveLength(10);
      expect(document.querySelectorAll('.domain-card .is-freed-tab')).toHaveLength(feedback ? 10 : 0);
      expect(document.querySelector('.free-memory')).toBeNull();
      vi.advanceTimersByTime(6025);
    }
  });

  test('counts every grouped copy and local file, excluding internal and ungroupable pages', async () => {
    const excluded = [extensionUrl, 'chrome://newtab/', 'chrome://settings', 'about:blank', 'edge://settings',
      'brave://settings', 'chrome-untrusted://new-tab-page/', 'data:text/plain,hello', '', undefined, 'bad url'];
    const { document } = await loadDashboard({
      tabs: [first, second, tab({ id: 3, url: 'file:///tmp/local.html' }),
        ...excluded.map((url, i) => tab({ id: 4 + i, url }))],
    });
    expect(document.getElementById('statTabs').textContent).toBe('3');
    expect(document.getElementById('tabOutDupeCount').textContent).toBe('2');
    expect(document.querySelectorAll('.domain-card')).toHaveLength(2);
    expect(document.querySelector('[data-action="free-memory-all"]').textContent).toContain('Sleep 3 inactive tabs');
    fireEvent.click(document.querySelector('.chip-close'));
    await flushAsyncWork();
    expect(document.getElementById('statTabs').textContent).toBe('2');
  });
});

describe('dashboard filters and layout', () => {
  const url = 'https://work.test/notes';
  const copies = [
    tab({ id: 10, url, title: 'Notes', index: 3, windowId: 415 }),
    tab({ id: 20, url, title: 'Notes', index: 1, windowId: 908, discarded: true }),
  ];
  const unique = tab({ id: 30, url: 'https://other.test/plan', title: 'Notes for Monday' });
  const select = (document, name) => fireEvent.click(document.querySelector(`[data-filter="${name}"]`));
  const ids = document => [...document.querySelectorAll('#openTabsMissions .page-chip[data-tab-id]')]
    .map(row => Number(row.dataset.tabId));

  test('counts copies separately and targets the selected copy without exposing bulk actions', async () => {
    const { chrome, document } = await loadDashboard({ tabs: [...copies, unique] });
    expect([...document.querySelectorAll('[data-filter] .num')].map(el => el.textContent)).toEqual(['3', '2', '1', '0']);
    expect(ids(document)).toEqual([10, 30]);
    select(document, 'duplicates');
    expect(ids(document)).toEqual([10, 20]);
    expect([...document.querySelectorAll('.chip-domain')].map(el => el.textContent))
      .toEqual(['Window 1 · Tab 4', 'Window 2 · Tab 2']);
    expect(document.querySelector('.free-memory, [data-action="dedup-keep-one"]')).toBeNull();
    expect(document.querySelector('[data-action="dedup-all-keep-one"]').textContent).toBe('Review 1 extra tab');
    fireEvent.click(document.querySelector('[data-tab-id="20"] .chip-target'));
    await flushAsyncWork();
    expect(chrome.tabs.update).toHaveBeenCalledWith(20, { active: true });
    fireEvent.click(document.querySelector('[data-tab-id="20"] .chip-close'));
    await flushAsyncWork();
    expect(chrome.tabs.remove).toHaveBeenCalledExactlyOnceWith(20);
    expect(ids(document)).toEqual([]);
    expect(document.querySelector('.filter-empty').textContent).toMatch(/No duplicate tabs/);
    expect(document.querySelector('[data-action="dedup-all-keep-one"]')).toBeNull();
    select(document, 'open');
    expect(ids(document)).toEqual([10, 30]);
  });

  test('search stays within the selected filter and Escape clears only the query', async () => {
    const { document } = await loadDashboard({ tabs: [...copies, unique] });
    const search = document.getElementById('tabSearch');
    fireEvent.input(search, { target: { value: 'notes' } });
    expect(ids(document)).toEqual([10, 20, 30]);
    select(document, 'duplicates');
    expect(ids(document)).toEqual([10, 20]);
    expect(document.querySelector('#openTabsSectionCount button')).toBeNull();
    select(document, 'sleeping');
    expect(ids(document)).toEqual([20]);
    fireEvent.input(search, { target: { value: 'monday' } });
    expect(document.querySelector('.tab-search-empty')).toBeTruthy();
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(search.value).toBe('');
    expect(document.querySelector('[aria-pressed="true"]').dataset.filter).toBe('sleeping');
    expect(ids(document)).toEqual([20]);
    expect(document.querySelector('.free-memory')).toBeNull();
  });

  test('review keeps keyboard focus away from the dashboard until Escape', async () => {
    const { document } = await loadDashboard({ tabs: copies });
    select(document, 'duplicates');
    const review = document.querySelector('[data-action="dedup-all-keep-one"]');
    fireEvent.click(review);
    await flushAsyncWork();
    const close = document.querySelector('.duplicate-review-close');
    expect(document.querySelector('.container').inert).toBe(true);
    fireEvent.keyDown(close, { key: 'k', metaKey: true });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: 'Escape' });
    expect(document.getElementById('duplicateReviewModal').hidden).toBe(true);
    expect(document.querySelector('.container').inert).toBe(false);
    expect(document.activeElement).toBe(review);
  });

  test('reopening Saved reloads active entries and keeps archived and dismissed pages out of counts', async () => {
    const item = { id: 'a', title: 'Reading', url, savedAt: reviewNow.toISOString() };
    const { document, storage } = await loadDashboard({ tabs: [], deferred: [
      item, { ...item, id: 'b', completed: true }, { ...item, id: 'c', dismissed: true },
    ] });
    expect(document.querySelector('[data-filter="saved"] .num').textContent).toBe('1');
    storage.deferred[0].completed = true;
    select(document, 'saved');
    await flushAsyncWork();
    expect(document.querySelector('[data-filter="saved"] .num').textContent).toBe('0');
    expect(document.getElementById('deferredEmpty').hidden).toBe(false);
    expect(document.getElementById('archiveCount').textContent).toBe('(2)');
    fireEvent.click(document.getElementById('archiveToggle'));
    expect(document.querySelectorAll('.archive-item')).toHaveLength(2);
  });

  test('keeps expansion through filtering and restores the original column on Undo', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const work = Array.from({ length: 9 }, (_, i) => tab({ id: i + 1, url: url + '/' + i }));
    const { document } = await loadDashboard({ tabs: [...work, staleTab(11), unique, tab({ id: 40, url: 'https://last.test/' })] });
    document.documentElement.style.setProperty('--columns', '2');
    fireEvent(document.defaultView, new document.defaultView.Event('resize'));
    const columns = () => [...document.querySelectorAll('#openTabsMissions .tab-column')].map(column =>
      [...column.querySelectorAll('.domain-card')].map(card => card.dataset.domainId));
    const initial = columns();
    expect(initial).toHaveLength(2);
    expect(initial[1]).toEqual(['domain-review.test', 'domain-last.test']);
    fireEvent.click(document.querySelector('[data-action="expand-chips"]'));
    select(document, 'sleeping');
    select(document, 'open');
    expect(document.querySelector('[data-action="collapse-chips"]').getAttribute('aria-expanded')).toBe('true');
    expandReview(document);
    await actOnReview(document, 11, 'Close');
    expect(columns()[1]).toEqual(['domain-last.test']);
    fireEvent.click(document.getElementById('reviewUndoButton'));
    await flushAsyncWork();
    expect(columns()).toEqual(initial);
    fireEvent.click(document.querySelector('[data-action="collapse-chips"]'));
    expect(document.querySelector('[data-action="expand-chips"]').textContent).toContain('Show 3 more');
    expect(document.querySelector('[data-expanded]')).toBeNull();
  });

  test('refreshes the system meter and removes stale values when the API is unavailable', async () => {
    const { document, chrome } = await loadDashboard({ tabs: [] });
    const meter = document.getElementById('systemMemoryMeter');
    const refresh = document.querySelector('[data-action="refresh-system-memory"]');
    expect(meter.getAttribute('aria-valuenow')).toBe('75.0');
    chrome.system.memory.getInfo.mockResolvedValueOnce({ capacity: 16 * gib, availableCapacity: 8 * gib });
    fireEvent.click(refresh);
    await flushAsyncWork();
    expect(meter.getAttribute('aria-valuenow')).toBe('50.0');
    expect(meter.style.getPropertyValue('--used')).toBe('50.0%');
    delete chrome.system.memory;
    fireEvent.click(refresh);
    await flushAsyncWork();
    expect(meter.hidden).toBe(true);
    expect(meter.hasAttribute('aria-valuenow')).toBe(false);
    expect(document.getElementById('systemMemoryUsage').textContent).toBe('');
    expect(document.getElementById('systemMemoryStats').textContent).toContain('unavailable');
  });

  test('updates the greeting and date at local midnight without a reload', async () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 12, 23, 59, 59) });
    const { document } = await loadDashboard({ tabs: [] });
    expect(document.getElementById('greeting').textContent).toBe('Good evening');
    expect(document.getElementById('dateDisplay').dateTime).toBe('2026-12-12');
    vi.advanceTimersByTime(1000);
    expect(document.getElementById('greeting').textContent).toBe('Good morning');
    expect(document.getElementById('dateDisplay').textContent).toBe('Sunday, December 13, 2026');
  });
});

describe('new tab dashboard seam', () => {
  test('renders grouped tabs, saved tabs, and the system memory snapshot', async () => {
    vi.useFakeTimers({ now: new Date('2026-07-05T12:00:00Z') });
    const { document } = await loadDashboard({
      tabs: [
        tab({ id: 1, url: 'https://alpha.test/article', title: 'Alpha article' }),
        tab({ id: 2, url: 'https://beta.test/home', title: 'Beta home', active: true }),
        tab({ id: 3, url: 'https://music.test/player', title: 'Music player', audible: true }),
        tab({ id: 4, url: 'chrome://settings', title: 'Settings' }),
      ],
      deferred: [
        {
          id: 'saved-1',
          url: 'https://later.test/read',
          title: 'Later reading',
          savedAt: '2026-07-05T11:30:00.000Z',
          completed: false,
          dismissed: false,
        },
      ],
    });

    const page = within(document.body);
    expect(page.getByText('Alpha Test')).toBeTruthy();
    expect(page.getByText('Beta Test')).toBeTruthy();
    expect(page.getByText('Music Test')).toBeTruthy();
    expect(page.getByText('75.0% used')).toBeTruthy();
    expect(page.getByRole('button', { name: /Sleep 1 inactive tab/i })).toBeTruthy();
    fireEvent.click(document.querySelector('[data-filter="saved"]'));
    expect(page.getByText('Later reading')).toBeTruthy();
  });

  test('renders open and saved favicons only through the local extension endpoint', async () => {
    const openUrl = 'https://alpha.test/article?mode=preview&variant=b#top';
    const savedUrl = 'https://later.test/read';
    const { document } = await loadDashboard({
      tabs: [tab({ id: 1, url: openUrl, title: 'Alpha article' })],
      deferred: [{ id: 'saved-1', url: savedUrl, title: 'Later reading',
        savedAt: reviewNow.toISOString(), completed: false, dismissed: false }],
    });

    for (const [filter, selector, pageUrl] of [
      ['open', '.chip-favicon', openUrl],
      ['saved', '.deferred-title img', savedUrl],
    ]) {
      fireEvent.click(document.querySelector(`[data-filter="${filter}"]`));
      const src = new URL(document.querySelector(selector).getAttribute('src'));
      expect(src.protocol).toBe('chrome-extension:');
      expect(src.host).toBe('tab-out-test');
      expect(src.pathname).toBe('/_favicon/');
      expect(src.searchParams.get('pageUrl')).toBe(pageUrl);
      expect(src.searchParams.get('size')).toBe('16');
    }
    expect(document.querySelector('link[href^="https://"]')).toBeNull();
  });

  test('opens a duplicate review dialog and lets the user close one extra tab at a time', async () => {
    const { audioContext, chrome, document } = await loadDashboard({
      tabs: [
        tab({ id: 1, url: 'https://alpha.test/article', title: 'Alpha article' }),
        tab({ id: 2, url: 'https://alpha.test/article', title: 'Alpha article', active: true }),
        tab({ id: 3, url: 'https://beta.test/research', title: 'Beta research' }),
        tab({ id: 4, url: 'https://beta.test/research', title: 'Beta research' }),
        tab({ id: 5, url: 'https://beta.test/research', title: 'Beta research' }),
        tab({ id: 6, url: 'https://gamma.test/unique', title: 'Gamma note' }),
      ],
    });
    const page = within(document.body);

    fireEvent.click(document.querySelector('[data-filter="duplicates"]'));
    fireEvent.click(page.getByRole('button', { name: /Review 3 extra tabs/i }));
    await flushAsyncWork();

    const dialog = page.getByRole('dialog', { name: /review duplicate tabs/i });
    expect(within(dialog).getByText('3 extra tabs to review')).toBeTruthy();
    expect(within(dialog).getAllByText('Alpha article').length).toBeGreaterThan(0);

    const alphaKeepButton = within(dialog)
      .getAllByRole('button', { name: /Keep tab: Alpha article/i })
      .find(button => button.getAttribute('aria-pressed') === 'false');
    fireEvent.click(alphaKeepButton);
    await flushAsyncWork();

    fireEvent.click(within(page.getByRole('dialog', { name: /review duplicate tabs/i })).getByRole('button', { name: /Close duplicate tab: Alpha article/i }));
    await flushAsyncWork();

    expect(chrome.tabs.remove).toHaveBeenCalledWith(2);
    expect(audioContext).toHaveBeenCalledTimes(1);
    expect(within(page.getByRole('dialog', { name: /review duplicate tabs/i })).getByText('2 extra tabs to review')).toBeTruthy();
  });

  test('sleep actions optimistically keep earlier tabs sleeping across later tab fetches', async () => {
    vi.useFakeTimers({ now: new Date('2026-07-05T12:00:00Z') });
    const { chrome, document } = await loadDashboard({
      tabs: [
        tab({ id: 1, url: 'https://alpha.test/article', title: 'Alpha article' }),
        tab({ id: 2, url: 'https://beta.test/research', title: 'Beta research' }),
        tab({ id: 3, url: 'https://active.test/current', title: 'Active work', active: true }),
      ],
    });
    const page = within(document.body);
    const alphaCard = document.querySelector('[data-tab-id="1"]').closest('.domain-card');

    fireEvent.click(within(alphaCard).getByRole('button', { name: /Sleep 1 tab/i }));
    await flushAsyncWork();

    const alphaChip = document.querySelector('[data-tab-id="1"]');
    expect(chrome.tabs.discard).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.discard).toHaveBeenLastCalledWith(1);
    expect(alphaChip.classList.contains('is-sleeping-tab')).toBe(true);
    expect(alphaChip.classList.contains('is-freed-tab')).toBe(true);
    expect(alphaChip.querySelector('.chip-state-bar').getAttribute('aria-label')).toMatch(/Freed by Tab Out/i);

    fireEvent.click(page.getByRole('button', { name: /Sleep 1 inactive tab/i }));
    await flushAsyncWork();

    expect(chrome.tabs.discard.mock.calls.map(([tabId]) => tabId)).toEqual([1, 2]);
    expect(alphaChip.classList.contains('is-sleeping-tab')).toBe(true);
    expect(alphaChip.querySelector('.chip-state-bar').getAttribute('aria-label')).toMatch(/Freed by Tab Out/i);

    vi.advanceTimersByTime(6025);
    await flushAsyncWork();

    expect(alphaChip.classList.contains('is-sleeping-tab')).toBe(true);
    expect(alphaChip.classList.contains('is-freed-tab')).toBe(false);
    expect(alphaChip.querySelector('.chip-state-bar').getAttribute('aria-label')).toMatch(/Sleeping tab/i);
  });

  test('keeps Needs Review collapsed until the user expands its groups', async () => {
    vi.useFakeTimers({ now: new Date('2026-07-05T12:00:00Z') });
    const { document } = await loadDashboard({
      tabs: [
        tab({
          id: 1,
          url: 'https://www.figma.com/file/old-design',
          title: 'Old design',
          lastAccessed: new Date('2026-06-26T12:00:00Z').getTime(),
        }),
        tab({
          id: 2,
          url: 'https://www.figma.com/file/current-design',
          title: 'Current design',
          active: true,
          lastAccessed: new Date('2026-07-05T11:00:00Z').getTime(),
        }),
        tab({
          id: 3,
          url: 'https://www.figma.com/file/reference',
          title: 'Pinned reference',
          pinned: true,
          lastAccessed: new Date('2026-06-20T12:00:00Z').getTime(),
        }),
        tab({
          id: 4,
          url: 'https://www.figma.com/file/old-flow',
          title: 'Old flow',
          lastAccessed: new Date('2026-06-27T12:00:00Z').getTime(),
        }),
        tab({
          id: 5,
          url: 'https://github.com/',
          title: 'GitHub',
          lastAccessed: new Date('2026-06-01T12:00:00Z').getTime(),
        }),
        tab({
          id: 6,
          url: 'https://www.figma.com/file/live-call',
          title: 'Live call',
          audible: true,
          lastAccessed: new Date('2026-06-01T12:00:00Z').getTime(),
        }),
      ],
    });
    const page = within(document.body);
    const firstDomainCard = document.querySelector('.domain-card');

    const reviewQueue = page.getByRole('region', { name: /needs review/i });
    expect(within(reviewQueue).getByRole('button', { name: /show/i }).getAttribute('aria-expanded')).toBe('false');
    expect(within(reviewQueue).queryByText('Figma')).toBeNull();

    fireEvent.click(within(reviewQueue).getByRole('button', { name: /show/i }));

    const expandedQueue = page.getByRole('region', { name: /needs review/i });
    const collapseButton = within(expandedQueue).getByRole('button', { name: /collapse needs review/i });
    expect(collapseButton.getAttribute('aria-expanded')).toBe('true');
    expect(collapseButton.classList.contains('action-btn')).toBe(false);
    expect(within(expandedQueue).getByText('Figma')).toBeTruthy();
    expect(within(expandedQueue).getByText('2 tabs need review · oldest 9 days')).toBeTruthy();
    expect(within(expandedQueue).queryByText('Homepages')).toBeNull();
    expect(document.querySelector('.domain-card') === firstDomainCard).toBe(true);

    fireEvent.click(collapseButton);

    expect(within(page.getByRole('region', { name: /needs review/i })).queryByText('Figma')).toBeNull();
    expect(document.querySelector('.domain-card') === firstDomainCard).toBe(true);
  });

  test('expands stale tabs inline and keeps a single URL for 30 days', async () => {
    vi.useFakeTimers({ now: new Date('2026-07-05T12:00:00Z') });
    const { chrome, document } = await loadDashboard({
      tabs: [
        tab({ id: 1, url: 'https://www.figma.com/file/old-design', title: 'Old design', lastAccessed: new Date('2026-06-26T12:00:00Z').getTime() }),
        tab({ id: 2, url: 'https://www.figma.com/file/current-design', title: 'Current design', active: true, lastAccessed: new Date('2026-07-05T11:00:00Z').getTime() }),
        tab({ id: 3, url: 'https://www.figma.com/file/old-flow', title: 'Old flow', lastAccessed: new Date('2026-06-27T12:00:00Z').getTime() }),
      ],
    });
    const page = within(document.body);
    const firstDomainCard = document.querySelector('.domain-card');
    const collapsedQueue = page.getByRole('region', { name: /needs review/i });
    fireEvent.click(within(collapsedQueue).getByRole('button', { name: /show/i }));
    const reviewQueue = page.getByRole('region', { name: /needs review/i });

    fireEvent.click(within(reviewQueue).getByRole('button', { name: /review figma/i }));
    await flushAsyncWork();

    const expandedReview = page.getByRole('region', { name: /needs review/i });
    expect(within(expandedReview).getByRole('button', { name: 'Old design' })).toBeTruthy();
    expect(within(expandedReview).getByRole('button', { name: 'Old flow' })).toBeTruthy();
    expect(within(expandedReview).queryByRole('button', { name: 'Current design' })).toBeNull();
    expect(document.querySelector('.domain-card') === firstDomainCard).toBe(true);

    const refreshedQueue = page.getByRole('region', { name: /needs review/i });
    const snoozeButton = within(refreshedQueue.querySelector('[data-review-row-id="1"]')).getByRole('button', { name: 'Keep 30d' });
    fireEvent.click(snoozeButton);
    await flushAsyncWork();

    expect(within(page.getByRole('region', { name: /needs review/i })).queryByRole('button', { name: 'Old design' })).toBeNull();
    expect(within(page.getByRole('region', { name: /needs review/i })).getByRole('button', { name: 'Old flow' })).toBeTruthy();
    const [[{ reviewSnoozesByUrl }]] = chrome.storage.local.set.mock.calls.slice(-1);
    expect(Object.keys(reviewSnoozesByUrl).sort()).toEqual([
      'https://www.figma.com/file/old-design',
    ].sort());
  });

  test('shows at most six review groups ordered by their oldest stale tab', async () => {
    vi.useFakeTimers({ now: new Date('2026-07-05T12:00:00Z') });
    const daysAgo = (days) => new Date('2026-07-05T12:00:00Z').getTime() - days * 24 * 60 * 60 * 1000;
    const { document } = await loadDashboard({
      tabs: [
        tab({ id: 1, url: 'https://one.test/old', title: 'One', lastAccessed: daysAgo(8) }),
        tab({ id: 2, url: 'https://two.test/old', title: 'Two', lastAccessed: daysAgo(9) }),
        tab({ id: 3, url: 'https://three.test/old', title: 'Three', lastAccessed: daysAgo(10) }),
        tab({ id: 4, url: 'https://four.test/old', title: 'Four', lastAccessed: daysAgo(11) }),
        tab({ id: 5, url: 'https://five.test/old', title: 'Five', lastAccessed: daysAgo(12) }),
        tab({ id: 6, url: 'https://six.test/old', title: 'Six', lastAccessed: daysAgo(13) }),
        tab({ id: 7, url: 'https://seven.test/old', title: 'Seven', lastAccessed: daysAgo(14) }),
      ],
    });
    const page = within(document.body);
    const collapsedQueue = page.getByRole('region', { name: /needs review/i });
    fireEvent.click(within(collapsedQueue).getByRole('button', { name: /show/i }));
    const reviewQueue = page.getByRole('region', { name: /needs review/i });
    const labels = [...reviewQueue.querySelectorAll('.needs-review-copy strong')].map(item => item.textContent);

    expect(labels).toEqual(['Seven Test', 'Six Test', 'Five Test', 'Four Test', 'Three Test', 'Two Test']);
  });

  test('search shows a flat list for case-insensitive terms and restores domain groups when cleared', async () => {
    const { document } = await loadDashboard({
      tabs: [
        tab({ id: 1, url: 'https://symphony.test/home', title: 'Applied Symphony AI' }),
        tab({ id: 2, url: 'https://other.test/article', title: 'Unrelated article' }),
      ],
    });
    const page = within(document.body);
    const search = page.getByRole('searchbox', { name: /search open tabs/i });

    fireEvent.input(search, { target: { value: 'applied AI' } });

    expect(page.getByText('Search results')).toBeTruthy();
    expect(page.getByText('Applied Symphony AI')).toBeTruthy();
    expect(page.getByText('Symphony Test')).toBeTruthy();
    expect(page.queryByText('Unrelated article')).toBeNull();
    expect(document.querySelector('.mission-card[data-domain-id]')).toBeNull();
    expect(page.getByText('1 match')).toBeTruthy();
    expect(document.getElementById('openTabsSectionCount').textContent).toBe('');

    fireEvent.click(page.getByRole('button', { name: /clear search/i }));

    expect(page.getByText('Symphony Test')).toBeTruthy();
    expect(page.getByText('Other Test')).toBeTruthy();
  });

  const duplicateUrl = 'https://example.test/duplicate-search';
  const firstCopy = tab({ id: 101, url: duplicateUrl, title: 'First copy', windowId: 1 });
  const secondCopy = tab({ id: 202, url: duplicateUrl, title: 'Second copy', windowId: 2 });

  function findSearchCopy(document, id) {
    fireEvent.input(document.getElementById('tabSearch'), { target: { value: 'duplicate-search' } });
    return document.querySelector(`.search-results-card .page-chip[data-tab-id="${id}"]`);
  }

  test('focuses the selected same-URL search result in the current window', async () => {
    const { document, chrome } = await loadDashboard({ tabs: [firstCopy, secondCopy] });
    fireEvent.click(findSearchCopy(document, firstCopy.id));
    await flushAsyncWork();

    expect(chrome.tabs.update.mock.calls).toEqual([[firstCopy.id, { active: true }]]);
    expect(chrome.windows.update).toHaveBeenCalledWith(firstCopy.windowId, { focused: true });
  });

  test('closes only the selected same-URL search result', async () => {
    const { document, chrome } = await loadDashboard({ tabs: [firstCopy, secondCopy] });
    fireEvent.click(findSearchCopy(document, secondCopy.id).querySelector('.chip-close'));
    await flushAsyncWork();

    expect(chrome.tabs.remove.mock.calls).toEqual([[secondCopy.id]]);
    expect(document.querySelector(`.search-results-card [data-tab-id="${firstCopy.id}"]`)).toBeTruthy();
  });

  test('saves a search result by URL but closes only the selected copy', async () => {
    const { document, chrome, storage } = await loadDashboard({ tabs: [firstCopy, secondCopy] });
    fireEvent.click(findSearchCopy(document, secondCopy.id).querySelector('.chip-save'));
    await flushAsyncWork();
    fireEvent.click(findSearchCopy(document, firstCopy.id).querySelector('.chip-save'));
    await flushAsyncWork();

    expect(chrome.tabs.remove.mock.calls).toEqual([[secondCopy.id], [firstCopy.id]]);
    expect(storage.deferred.map(({ url }) => url)).toEqual([duplicateUrl]);
  });

  test.each([
    ['closed', '.chip-close', null],
    ['navigated', '.chip-close', { url: 'https://example.test/different' }],
    ['navigating', '.chip-close', { pendingUrl: 'https://example.test/different' }],
    ['closed', '.chip-save', null],
  ])('refreshes instead of acting when the selected search result has %s (%s)', async (_status, action, change) => {
    const { document, chrome, setTabs, storage } = await loadDashboard({ tabs: [firstCopy, secondCopy] });
    const button = findSearchCopy(document, secondCopy.id).querySelector(action);
    setTabs(change ? [firstCopy, { ...secondCopy, ...change }] : [firstCopy]);
    fireEvent.click(button);
    await flushAsyncWork();

    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(storage.deferred).toEqual([]);
    expect(document.body.textContent).toContain('This tab changed or closed');
  });

  test('does not close a search result that navigates during the save', async () => {
    const { document, chrome, setTabs, storage } = await loadDashboard({ tabs: [firstCopy, secondCopy] });
    chrome.storage.local.set.mockImplementationOnce(async patch => {
      Object.assign(storage, structuredClone(patch));
      setTabs([firstCopy, { ...secondCopy, url: 'https://example.test/different' }]);
    });

    fireEvent.click(findSearchCopy(document, secondCopy.id).querySelector('.chip-save'));
    await flushAsyncWork();

    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(storage.deferred.map(({ url }) => url)).toEqual([duplicateUrl]);
    expect(document.getElementById('toastText').textContent).toBe('Saved for later; this tab changed or closed');
  });

  test('Ctrl+K focuses Tab Search when the user is not already typing', async () => {
    const { document } = await loadDashboard({
      tabs: [tab({ id: 1, url: 'https://alpha.test/article', title: 'Alpha article' })],
    });
    const search = within(document.body).getByRole('searchbox', { name: /search open tabs/i });

    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });

    expect(document.activeElement).toBe(search);
  });

  test('mouse press on the Search trigger moves focus to Tab Search', async () => {
    const { document } = await loadDashboard({
      tabs: [tab({ id: 1, url: 'https://alpha.test/article', title: 'Alpha article' })],
    });
    const page = within(document.body);
    const trigger = page.getByRole('button', { name: /focus tab search/i });
    const search = page.getByRole('searchbox', { name: /search open tabs/i });

    trigger.dispatchEvent(new document.defaultView.Event('mousedown', { bubbles: true, cancelable: true }));

    expect(search.matches(':focus')).toBe(true);
  });
});

describe('Now playing', () => {
  const player = tab({ id: 10, title: 'Radio', url: 'https://radio.test/live', index: 0, audible: true });

  test('shows each audible, unmuted copy and focuses the chosen tab and window', async () => {
    const { document, chrome } = await loadDashboard({ tabs: [
      player,
      { ...player, id: 11, windowId: 2, index: 2 },
      { ...player, id: 12, title: 'Muted radio', mutedInfo: { muted: true } },
      { ...player, id: 13, title: 'Paused radio', audible: false },
    ] });
    const strip = within(document.body).getByRole('region', { name: 'Now playing' });
    const buttons = within(strip).getAllByRole('button');
    expect(buttons.map(button => button.textContent)).toEqual(['Radio · Window 1 · Tab 1', 'Radio · Window 2 · Tab 3']);
    fireEvent.click(buttons[1]);
    await flushAsyncWork();
    expect(chrome.tabs.update).toHaveBeenCalledExactlyOnceWith(11, { active: true });
    expect(chrome.windows.update).toHaveBeenCalledExactlyOnceWith(2, { focused: true });
  });

  test('tracks playback, title, mute and close events without losing focus on a continuing source', async () => {
    const { document, setTabs, tabListeners } = await loadDashboard({ tabs: [] });
    const strip = document.getElementById('playingTabs');
    expect(strip.hidden).toBe(true);

    async function change(patch) {
      const changed = { ...player, ...patch };
      setTabs([changed]);
      tabListeners.onUpdated(player.id, patch, changed);
      await flushAsyncWork();
    }
    await change({ audible: true });
    const button = within(strip).getByRole('button', { name: 'Radio' });
    button.focus();
    await change({ title: 'Next track' });
    expect(within(strip).getByRole('button', { name: 'Next track' })).toBe(button);
    expect(document.activeElement).toBe(button);
    await change({ mutedInfo: { muted: true } });
    expect(strip.hidden).toBe(true);
    await change({ mutedInfo: { muted: false } });
    expect(strip.hidden).toBe(false);
    await change({ audible: false });
    expect(strip.hidden).toBe(true);
    await change({ audible: true });
    setTabs([]);
    tabListeners.onRemoved(player.id, { windowId: 1 });
    await flushAsyncWork();
    expect(strip.hidden).toBe(true);
    expect(strip.querySelector('button')).toBeNull();
  });

  test('ignores a stale audio query when a source is replaced mid-refresh', async () => {
    const { chrome, document, setTabs, tabListeners } = await loadDashboard({ tabs: [] });
    let resolveFirst;
    chrome.tabs.query.mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve; }));
    tabListeners.onUpdated(player.id, { audible: true }, player);
    setTabs([{ ...player, id: 20, title: 'Replacement' }]);
    tabListeners.onReplaced(20, player.id);
    resolveFirst([player]);
    await flushAsyncWork();
    const strip = document.getElementById('playingTabs');
    expect(within(strip).getAllByRole('button').map(button => button.dataset.tabId)).toEqual(['20']);
  });
});

describe('inline Needs Review actions', () => {
  test('closes exactly the clicked URL copy and reopens it in its original position', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const first = staleTab(1);
    const second = staleTab(2, { url: first.url, title: 'Second copy', windowId: 2, index: 5 });
    const { document, chrome } = await loadDashboard({ tabs: [first, second] });
    expandReview(document);
    await actOnReview(document, 2, 'Close');
    expect(chrome.tabs.remove.mock.calls).toEqual([[2]]);
    expect(document.querySelector('[data-review-row-id="1"]')).toBeTruthy();
    expect(document.querySelector('[data-review-row-id="2"]')).toBeNull();
    fireEvent.click(within(document.body).getByRole('button', { name: 'Undo' }));
    await flushAsyncWork();
    expect(chrome.tabs.create).toHaveBeenCalledExactlyOnceWith({ url: first.url, windowId: 2, index: 5, active: false });
    expect(document.querySelector('[data-review-row-id="3"]')).toBeTruthy();
    expect(within(document.body).queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  test('focuses the clicked copy by ID without closing either copy', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const first = staleTab(1);
    const { document, chrome } = await loadDashboard({ tabs: [first, staleTab(2, { url: first.url, title: 'Other window', windowId: 2 })] });
    expandReview(document);
    fireEvent.click(within(document.body).getByRole('button', { name: 'Other window' }));
    await flushAsyncWork();
    expect(chrome.tabs.update).toHaveBeenCalledExactlyOnceWith(2, { active: true });
    expect(chrome.windows.update).toHaveBeenCalledWith(2, { focused: true });
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

  test('keeps all same-URL copies, persists only that URL, and can retry a storage failure', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const first = staleTab(1);
    const { document, chrome, storage } = await loadDashboard({ tabs: [first, staleTab(2, { url: first.url, windowId: 2 }), staleTab(3)] });
    expandReview(document);
    chrome.storage.local.set.mockRejectedValueOnce(new Error('Storage unavailable'));
    await actOnReview(document, 1, 'Keep 30d');
    expect(document.querySelector('[data-review-row-id="1"]')).toBeTruthy();
    expect(document.querySelector('[data-review-row-id="2"]')).toBeTruthy();
    expect(within(document.body).getByRole('alert').textContent).toMatch(/Storage unavailable/);
    await actOnReview(document, 1, 'Keep 30d');
    expect(storage.reviewSnoozesByUrl).toEqual({ [first.url]: reviewNow.getTime() + 30 * 86400000 });
    expect(document.querySelector('[data-review-row-id="1"]')).toBeNull();
    expect(document.querySelector('[data-review-row-id="2"]')).toBeNull();
    expect(document.querySelector('[data-review-row-id="3"]')).toBeTruthy();
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

  test('does not close a page when saving fails', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const { document, chrome, storage } = await loadDashboard({ tabs: [staleTab(1)] });
    expandReview(document);
    chrome.storage.local.set.mockRejectedValueOnce(new Error('Quota exceeded'));
    await actOnReview(document, 1, 'Save & close');
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(storage.deferred).toEqual([]);
    expect(within(document.body).getByRole('alert').textContent).toMatch(/Quota exceeded/);
  });

  test('retries a failed close without saving twice and Undo removes only its own new record', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const existing = { id: 'old-archive', url: staleTab(1).url, title: 'Archived page', completed: true, savedAt: reviewNow.toISOString() };
    const { document, chrome, storage } = await loadDashboard({ tabs: [staleTab(1)], deferred: [existing] });
    expandReview(document);
    chrome.tabs.remove.mockRejectedValueOnce(new Error('Close failed'));
    await actOnReview(document, 1, 'Save & close');
    expect(storage.deferred).toHaveLength(2);
    expect(within(document.body).getByRole('alert').textContent).toMatch(/Saved, but not closed/);
    await actOnReview(document, 1, 'Save & close');
    expect(storage.deferred).toHaveLength(2);
    fireEvent.click(within(document.body).getByRole('button', { name: 'Undo' }));
    await flushAsyncWork();
    expect(storage.deferred).toEqual([existing]);
    expect(chrome.tabs.create).toHaveBeenCalledTimes(1);
  });

  test('reuses an existing active saved item and leaves it intact on Undo', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const existing = { id: 'existing', url: staleTab(1).url, title: 'Already saved', completed: false, savedAt: reviewNow.toISOString() };
    const { document, storage } = await loadDashboard({ tabs: [staleTab(1)], deferred: [existing] });
    expandReview(document);
    await actOnReview(document, 1, 'Save & close');
    expect(storage.deferred).toEqual([existing]);
    fireEvent.click(within(document.body).getByRole('button', { name: 'Undo' }));
    await flushAsyncWork();
    expect(storage.deferred).toEqual([existing]);
  });

  test('retains only the last successful close for ten seconds and falls back when its window is gone', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const { document, chrome } = await loadDashboard({ tabs: [staleTab(1), staleTab(2, { windowId: 2 })] });
    expandReview(document);
    await actOnReview(document, 1, 'Close');
    vi.advanceTimersByTime(9000);
    await actOnReview(document, 2, 'Close');
    vi.advanceTimersByTime(2000);
    chrome.windows.get.mockRejectedValueOnce(new Error('No window'));
    fireEvent.click(within(document.body).getByRole('button', { name: 'Undo' }));
    await flushAsyncWork();
    expect(chrome.tabs.create).toHaveBeenCalledExactlyOnceWith({ url: staleTab(2).url, active: false, windowId: 1 });
    await actOnReview(document, 3, 'Close');
    vi.advanceTimersByTime(10000);
    expect(within(document.body).queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  test('retries Undo after a storage failure without reopening another copy', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const { document, chrome, storage } = await loadDashboard({ tabs: [staleTab(1)] });
    expandReview(document);
    await actOnReview(document, 1, 'Save & close');
    chrome.storage.local.set.mockRejectedValueOnce(new Error('Storage offline'));
    fireEvent.click(within(document.body).getByRole('button', { name: 'Undo' }));
    await flushAsyncWork();
    expect(chrome.tabs.create).toHaveBeenCalledTimes(1);
    expect(storage.deferred).toHaveLength(1);
    fireEvent.click(within(document.body).getByRole('button', { name: 'Undo' }));
    await flushAsyncWork();
    expect(chrome.tabs.create).toHaveBeenCalledTimes(1);
    expect(storage.deferred).toEqual([]);
  });

  test('keeps the original groups and rows across actions, search and collapsing', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const tabs = [staleTab(1), staleTab(2, { url: 'https://second.test/a' }), staleTab(3, { url: 'https://third.test/a' }), staleTab(4, { url: 'https://fourth.test/a', lastAccessed: reviewNow.getTime() - 8 * 86400000 })];
    const { document, setTabs } = await loadDashboard({ tabs });
    expandReview(document);
    setTabs([...tabs, staleTab(5, { url: 'https://new.test/a', lastAccessed: reviewNow.getTime() - 40 * 86400000 }), staleTab(6)]);
    await actOnReview(document, 1, 'Close');
    let queue = within(document.body).getByRole('region', { name: /needs review/i });
    expect(within(queue).getByText(/All reviewed. Choose another group/)).toBeTruthy();
    expect(within(queue).getByRole('button', { name: 'Review Second Test' }).getAttribute('aria-expanded')).toBe('false');
    expect(queue.querySelector('[data-review-row-id="6"]')).toBeNull();
    const search = within(document.body).getByRole('searchbox', { name: /Search open tabs/i });
    fireEvent.input(search, { target: { value: 'anything' } });
    fireEvent.click(within(document.body).getByRole('button', { name: 'Clear search' }));
    queue = within(document.body).getByRole('region', { name: /needs review/i });
    expect([...queue.querySelectorAll('.needs-review-copy strong')].map(item => item.textContent)).toEqual(['Review Test', 'Second Test', 'Third Test', 'Fourth Test']);
    fireEvent.click(within(queue).getByRole('button', { name: 'Review Second Test' }));
    queue = within(document.body).getByRole('region', { name: /needs review/i });
    expect(within(queue).getByRole('button', { name: 'Review page 2' })).toBeTruthy();
    expect(queue.querySelectorAll('.review-group-body:not([hidden])')).toHaveLength(1);
  });

  test('refuses to close a candidate whose URL or protected state changed', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const { document, chrome, setTabs } = await loadDashboard({ tabs: [staleTab(1)] });
    expandReview(document);
    setTabs([staleTab(1, { url: 'https://review.test/unsaved-work' })]);
    await actOnReview(document, 1, 'Close');
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(within(document.body).getByRole('alert').textContent).toMatch(/navigated elsewhere/);
    setTabs([staleTab(1, { pendingUrl: 'https://review.test/new' })]);
    await actOnReview(document, 1, 'Save & close');
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(chrome.storage.local.set).not.toHaveBeenCalled();
    setTabs([staleTab(1, { audible: true })]);
    await actOnReview(document, 1, 'Save & close');
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(chrome.storage.local.set).not.toHaveBeenCalled();
  });

  test('prevents double clicks while closing and returns keyboard focus to the group when complete', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const { document, chrome } = await loadDashboard({ tabs: [staleTab(1)] });
    expandReview(document);
    let finishClose;
    const remove = chrome.tabs.remove.getMockImplementation();
    chrome.tabs.remove.mockImplementationOnce(id => new Promise(resolve => { finishClose = async () => { await remove(id); resolve(); }; }));
    const close = document.querySelector('[data-action="review-close"]');
    close.focus();
    fireEvent.click(close);
    await flushAsyncWork();
    fireEvent.click(document.querySelector('[data-action="review-close"]'));
    expect(chrome.tabs.remove).toHaveBeenCalledTimes(1);
    await finishClose();
    await flushAsyncWork();
    expect(document.getElementById('openTabsSection').style.display).toBe('block');
    expect(document.activeElement.getAttribute('aria-label')).toBe('Collapse Review Test');
    expect(within(document.body).getByText('All reviewed for now')).toBeTruthy();
  });
});

describe('Saved for Later titles', () => {
  test.each(['card', 'search'])('keeps the full page title searchable after saving from %s', async source => {
    vi.useFakeTimers({ now: reviewNow });
    const url = 'https://github.com/foo/bar/pull/12';
    const title = '修复新标签页搜索 · Pull Request #12 · foo/bar';
    const { document, storage } = await loadDashboard({ tabs: [tab({ id: 1, url, title })] });
    if (source === 'search') {
      fireEvent.input(document.getElementById('tabSearch'), { target: { value: '修复' } });
    }
    const chip = document.querySelector('.page-chip[data-tab-id="1"]');
    expect(chip.querySelector('.chip-text').textContent).toBe('foo/bar PR #12');
    fireEvent.click(chip.querySelector('.chip-save'));
    await flushAsyncWork();
    expect(storage.deferred).toMatchObject([{ url, title }]);

    fireEvent.click(document.querySelector('[data-filter="saved"]'));
    if (source === 'search') {
      expect(document.querySelector('.deferred-title').textContent).toContain(title);
      fireEvent.click(document.querySelector('[data-action="clear-tab-search"]'));
    }
    fireEvent.click(document.querySelector('.deferred-checkbox'));
    await flushAsyncWork();
    vi.advanceTimersByTime(1100);
    await flushAsyncWork();
    fireEvent.click(document.getElementById('archiveToggle'));
    const search = document.getElementById('archiveSearch');
    fireEvent.input(search, { target: { value: 'no such page' } });
    await flushAsyncWork();
    expect(document.querySelector('.archive-item-title')).toBeNull();
    fireEvent.input(search, { target: { value: '修复' } });
    await flushAsyncWork();
    expect(document.querySelector('.archive-item-title')?.href).toBe(url);
  });

  test('uses the URL when a reviewed tab has no title', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const page = staleTab(1, { title: '' });
    const { document, storage } = await loadDashboard({ tabs: [page] });
    expandReview(document);
    await actOnReview(document, page.id, 'Save & close');
    expect(storage.deferred).toMatchObject([{ url: page.url, title: page.url }]);
  });
});
