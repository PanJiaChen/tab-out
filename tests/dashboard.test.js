import { afterEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, within } from '@testing-library/dom';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { URL } from 'node:url';
import { setImmediate as nextTurn } from 'node:timers/promises';

const indexPath = new URL('../extension/index.html', import.meta.url);
const extensionUrl = 'chrome-extension://tab-out-test/index.html';
const gib = 1024 ** 3;
const reviewNow = new Date('2026-09-06T12:00:00Z');

function staleTab(id, overrides = {}) {
  return tab({ id, url: `https://review.test/page-${id}`, title: `Review page ${id}`, index: id - 1,
    lastAccessed: reviewNow.getTime() - 20 * 86400000, ...overrides });
}

function openReview(document) {
  fireEvent.click(document.querySelector('[data-filter="review"]'));
  return within(document.body).getByRole('region', { name: 'Review' });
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
  const tabEvents = Object.fromEntries(['onActivated', 'onUpdated', 'onCreated', 'onRemoved', 'onReplaced', 'onMoved', 'onAttached', 'onDetached']
    .map(name => {
      const listeners = [];
      tabListeners[name] = (...args) => listeners.forEach(listener => listener(...args));
      return [name, { addListener: listener => listeners.push(listener) }];
    }));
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
      discard: vi.fn(async id => ({ ...tabs.find(item => item.id === id), discarded: true })),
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
  const scripts = [...dom.window.document.querySelectorAll('script[src]')]
    .map(script => script.getAttribute('src'))
    .filter(src => src !== 'config.local.js');
  const sources = await Promise.all(scripts.map(src => readFile(new URL(src, indexPath), 'utf8')));
  dom.window.eval(sources.join('\n'));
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

describe('system memory feedback', () => {
  const first = tab({ id: 1, url: 'https://notes.test/doc' });
  const second = tab({ id: 2, url: 'https://work.test/plan' });
  const snapshot = availableCapacity => ({ capacity: 16 * gib, availableCapacity });
  const toast = document => document.getElementById('toastText').textContent;
  const sleep = document => fireEvent.click(document.querySelector('[data-action="free-memory-all"]'));
  function visibility(document, hidden) {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    fireEvent(document, new document.defaultView.Event('visibilitychange'));
  }

  test('refreshes once on return without polling or losing the last good reading on error', async () => {
    vi.useFakeTimers();
    const { chrome, document } = await loadDashboard({ tabs: [first] });
    const read = chrome.system.memory.getInfo.mockClear();
    const meter = document.getElementById('systemMemoryMeter');
    visibility(document, true);
    await vi.advanceTimersByTimeAsync(60000);
    expect(read).not.toHaveBeenCalled();
    read.mockResolvedValueOnce(snapshot(8 * gib));
    visibility(document, false);
    await vi.advanceTimersByTimeAsync(60000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(meter.getAttribute('aria-valuenow')).toBe('50.0');
    read.mockRejectedValueOnce(new Error('Unavailable'));
    visibility(document, true);
    visibility(document, false);
    await flushAsyncWork();
    expect(read).toHaveBeenCalledTimes(2);
    expect(meter.getAttribute('aria-valuenow')).toBe('50.0');
  });

  test('an older automatic reading cannot replace a newer manual refresh', async () => {
    const { chrome, document } = await loadDashboard({ tabs: [] });
    let finish;
    chrome.system.memory.getInfo.mockImplementationOnce(callback => { finish = callback; })
      .mockResolvedValueOnce(snapshot(8 * gib));
    visibility(document, false);
    fireEvent.click(document.querySelector('.system-memory-refresh'));
    await flushAsyncWork();
    finish(snapshot(2 * gib));
    await flushAsyncWork();
    expect(document.getElementById('systemMemoryUsage').textContent).toBe('50.0% used');
  });

  test.each([
    [snapshot(5 * gib + 420 * 1024 ** 2), ' · Available +420 MB'],
    [snapshot(3.5 * gib), ' · Available −1.5 GB'],
    [snapshot(5 * gib), ' · Available unchanged'],
    [snapshot(-1), ''],
    [snapshot(null), ''],
    [snapshot(17 * gib), ''],
    [{ capacity: 32 * gib, availableCapacity: 6 * gib }, ''],
    [null, ''],
  ])('compares two fresh readings and handles missing or invalid data (%j)', async (after, suffix) => {
    vi.useFakeTimers();
    const { chrome, document } = await loadDashboard({ tabs: [first] });
    const read = chrome.system.memory.getInfo.mockClear()
      .mockResolvedValueOnce(snapshot(5 * gib)).mockResolvedValueOnce(after);
    sleep(document);
    await flushAsyncWork();
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.invocationCallOrder[0]).toBeLessThan(chrome.tabs.discard.mock.invocationCallOrder[0]);
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledTimes(2);
    expect(toast(document)).toBe('1 tab put to sleep' + suffix);
    await vi.advanceTimersByTimeAsync(2600);
    expect(document.querySelector('#toast.visible')).toBeNull();
  });

  test('waits for the last discard and counts only confirmed tabs', async () => {
    vi.useFakeTimers();
    const { chrome, document } = await loadDashboard({ tabs: [first, second] });
    const read = chrome.system.memory.getInfo.mockClear();
    let finish;
    chrome.tabs.discard.mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    sleep(document);
    await flushAsyncWork();
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(1);
    finish({ ...second, discarded: true });
    await flushAsyncWork();
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledTimes(2);
    expect(toast(document)).toBe('1 tab put to sleep · 1 skipped · Available unchanged');
  });

  test('keeps Sleep working without the system memory API', async () => {
    vi.useFakeTimers();
    const { chrome, document } = await loadDashboard({ tabs: [first] });
    delete chrome.system.memory;
    sleep(document);
    await flushAsyncWork();
    await vi.advanceTimersByTimeAsync(1000);
    expect(chrome.tabs.discard).toHaveBeenCalledExactlyOnceWith(first.id);
    expect(toast(document)).toBe('1 tab put to sleep');
  });

  test('updates the panel without a delta if the initial reading failed', async () => {
    vi.useFakeTimers();
    const { chrome, document } = await loadDashboard({ tabs: [first] });
    chrome.system.memory.getInfo.mockResolvedValueOnce(null).mockResolvedValueOnce(snapshot(8 * gib));
    sleep(document);
    await flushAsyncWork();
    await vi.advanceTimersByTimeAsync(500);
    expect(toast(document)).toBe('1 tab put to sleep');
    expect(document.getElementById('systemMemoryUsage').textContent).toBe('50.0% used');
  });

  test('a previous group cannot overwrite feedback for a newer sleep action', async () => {
    vi.useFakeTimers();
    const { chrome, document } = await loadDashboard({ tabs: [first, second] });
    const read = chrome.system.memory.getInfo.mockClear();
    fireEvent.click(document.querySelector('[data-action="free-memory-domain"]'));
    await flushAsyncWork();
    await vi.advanceTimersByTimeAsync(200);
    sleep(document);
    await flushAsyncWork();
    read.mockResolvedValueOnce(snapshot(6 * gib)).mockResolvedValueOnce(snapshot(5 * gib));
    await vi.advanceTimersByTimeAsync(300);
    expect(toast(document)).toBe('1 tab put to sleep');
    await vi.advanceTimersByTimeAsync(200);
    expect(toast(document)).toBe('1 tab put to sleep · Available +1 GB');
  });

  test('does not report a memory change if Chrome discarded no tabs', async () => {
    vi.useFakeTimers();
    const { chrome, document } = await loadDashboard({ tabs: [first] });
    chrome.tabs.discard.mockResolvedValueOnce(undefined);
    sleep(document);
    await flushAsyncWork();
    await vi.advanceTimersByTimeAsync(1000);
    expect(toast(document)).toBe('No tabs were put to sleep');
  });

  test('skips the delayed reading while hidden', async () => {
    vi.useFakeTimers();
    const { chrome, document } = await loadDashboard({ tabs: [first] });
    const read = chrome.system.memory.getInfo.mockClear();
    sleep(document);
    await flushAsyncWork();
    visibility(document, true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(toast(document)).toBe('1 tab put to sleep');
  });
});

describe('cleanup and dashboard consistency', () => {
  const url = 'https://work.test/article';
  const first = tab({ id: 1, url, title: 'First' });
  const second = tab({ id: 2, url, title: 'Second', windowId: 2 });

  test('keeps search and hover text consistent across views', async () => {
    const { document } = await loadDashboard({ tabs: [first] });
    const input = document.getElementById('tabSearch');
    expect(input.placeholder).toBe('Search tabs');
    expect(document.querySelector('.system-memory-refresh').title).toBe('Refresh memory usage');
    expect(document.querySelector('.chip-save').title).toBe('Save for later and close');
    expect(document.querySelector('.chip-close').title).toBe('Close tab');
    fireEvent.click(document.querySelector('[data-filter="saved"]'));
    expect(input.placeholder).toBe('Search saved tabs');
    fireEvent.input(input, { target: { value: 'missing' } });
    expect(document.getElementById('deferredEmpty').textContent).toBe('No matching tabs');
    fireEvent.click(document.querySelector('[data-filter="open"]'));
    expect(input.placeholder).toBe('Search tabs');
  });

  test('shows the tab count after a group sleep action', async () => {
    const { document } = await loadDashboard({ tabs: [first, second] });
    fireEvent.click(document.querySelector('[data-action="free-memory-domain"]'));
    await flushAsyncWork();
    expect(document.getElementById('toastText').textContent).toBe('2 tabs put to sleep');
  });

  test.each([1, 11])('explains %i extra copies on hover and focus without closing anything', async extras => {
    const tabs = Array.from({ length: extras + 1 }, (_, i) => ({ ...first, id: i + 1 }));
    const { chrome, document } = await loadDashboard({ tabs });
    const button = document.querySelector('[data-action="dedup-keep-one"]');
    const tip = document.getElementById(button.getAttribute('aria-describedby'));
    const action = `Close ${extras} duplicate${extras === 1 ? '' : 's'}`;
    expect(button.hasAttribute('title')).toBe(false);
    expect(button.getAttribute('aria-label')).toBe(`${action} in Work Test`);
    expect(tip.hidden).toBe(true);

    fireEvent.pointerOver(button.querySelector('svg'));
    expect(within(document.body).getByRole('tooltip')).toBe(tip);
    expect(tip.querySelector('strong').textContent).toBe(action);
    expect(tip.textContent.trim().replace(/\s+/g, ' ')).toBe(`${action} and keep one copy of each page`);
    fireEvent.pointerOut(button, { relatedTarget: tip });
    expect(tip.hidden).toBe(false);
    fireEvent.pointerOut(tip, { relatedTarget: document.body });
    expect(tip.hidden).toBe(true);

    button.focus();
    expect(tip.hidden).toBe(false);
    fireEvent.keyDown(button, { key: 'Escape' });
    expect(tip.hidden).toBe(true);
    expect(document.activeElement).toBe(button);
    button.blur();
    button.focus();
    expect(tip.hidden).toBe(false);
    button.blur();
    expect(tip.hidden).toBe(true);
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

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
    expect(document.getElementById('reviewUndoText').textContent).toBe(button === '.chip-save' ? 'Saved for later' : 'Tab closed');
    expect(document.getElementById('reviewUndoButton').textContent).toBe('Undo');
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
    expect(button.title).toBe('Free up memory without closing tabs');
    expect(button.textContent).toContain('Sleep 1');
    setTabs([first, second, { ...first, id: 3 }, { ...first, id: 4, url: 'https://new.test/' }]);
    fireEvent.click(button);
    await flushAsyncWork();
    expect(document.getElementById('toastText').textContent).toBe('1 tab put to sleep');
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
    openReview(document);
    expect(document.querySelector('.review-tab').dataset.reviewRowId).toBe('42');
    fireEvent.click(document.querySelector('[data-filter="open"]'));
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

describe('incremental dashboard rendering', () => {
  const notes = tab({ id: 1, title: 'Project notes', url: 'https://work.test/notes', index: 0 });
  const plan = tab({ id: 2, title: 'Project plan', url: 'https://plan.test/doc', index: 1 });
  const copy = tab({ ...notes, id: 3, index: 2 });

  function search(document, value) {
    const input = document.getElementById('tabSearch');
    input.focus();
    fireEvent.input(input, { target: { value } });
  }

  test('typing only updates changed results and clearing restores the original grid', async () => {
    const { document } = await loadDashboard({ tabs: [notes, plan] });
    const gridRow = document.querySelector('[data-tab-id="2"]');
    search(document, 'pro');
    const result = document.querySelector('[data-tab-id="2"]');
    fireEvent.keyDown(document.activeElement, { key: 'ArrowDown' });
    search(document, 'proj');
    expect(document.querySelector('[data-tab-id="2"]')).toBe(result);
    expect(document.querySelector('.is-search-current').dataset.tabId).toBe('1');
    search(document, 'plan');
    expect(document.querySelectorAll('.page-chip')).toHaveLength(1);
    expect(document.querySelector('.is-search-current')).toBe(result);
    search(document, 'no such match');
    expect(document.querySelector('.tab-search-empty').textContent).toBe('No matching tabs');
    expect(document.querySelector('.page-chip')).toBeNull();
    search(document, '');
    expect(document.querySelector('[data-tab-id="2"]')).toBe(gridRow);
  });

  test('closing a search result updates copy counts and preserves unrelated results and cards', async () => {
    const { document, chrome } = await loadDashboard({ tabs: [notes, plan, copy] });
    const untouched = document.querySelector('[data-tab-id="2"]');
    search(document, 'project');
    const result = document.querySelector('[data-tab-id="2"]');
    fireEvent.click(document.querySelector('[data-tab-id="3"] .chip-close'));
    await flushAsyncWork();
    expect(chrome.tabs.remove).toHaveBeenCalledExactlyOnceWith(3);
    expect(document.querySelector('[data-tab-id="2"]')).toBe(result);
    expect(document.querySelector('[data-tab-id="1"] .chip-domain').textContent).not.toContain('Window');
    search(document, '');
    expect(document.querySelector('[data-tab-id="2"]')).toBe(untouched);
    expect(document.querySelector('.chip-dupe-badge')).toBeNull();
    expect(document.getElementById('statTabs').textContent).toBe('2');
  });

  test('a refreshed snapshot invalidates cached titles, search text and sleep eligibility', async () => {
    const { document, setTabs } = await loadDashboard({ tabs: [notes, plan] });
    search(document, 'project');
    setTabs([notes, { ...plan, pinned: true, title: 'Revised roadmap' }]);
    fireEvent.click(document.querySelector('[data-tab-id="1"] .chip-close'));
    await flushAsyncWork();
    expect(document.querySelector('.tab-search-empty')).toBeTruthy();
    search(document, 'roadmap');
    expect(document.querySelector('.chip-text').textContent).toBe('Revised roadmap');
    search(document, '');
    expect(document.querySelector('.chip-text').textContent).toBe('Revised roadmap');
    expect(document.querySelector('[data-action="free-memory-domain"]')).toBeNull();
  });

  test('rechecks visible window positions after a close shifts expanded copies', async () => {
    const { document, setTabs } = await loadDashboard({ tabs: [notes, plan, copy] });
    fireEvent.click(document.querySelector('.chip-dupe-badge'));
    expect(document.querySelector('[data-tab-id="3"] .chip-domain').textContent).toContain('Tab 3');
    setTabs([notes, plan, { ...copy, index: 1 }]);
    fireEvent.click(document.querySelector('[data-tab-id="2"] .chip-close'));
    await flushAsyncWork();
    expect(document.querySelector('[data-tab-id="3"] .chip-domain').textContent).toContain('Tab 2');
  });

  test('closing one of many tabs only parses the changed domain card', async () => {
    const tabs = Array.from({ length: 240 }, (_, id) => tab({
      id, url: `https://team${Math.floor(id / 10)}.test/doc/${id}`,
    }));
    const { document } = await loadDashboard({ tabs });
    const html = vi.spyOn(document.defaultView.Element.prototype, 'innerHTML', 'set');
    fireEvent.click(document.querySelector('[data-tab-id="1"] .chip-close'));
    await flushAsyncWork();
    const rendered = html.mock.calls.filter(([markup]) => markup.includes('mission-card domain-card'));
    expect(rendered).toHaveLength(1);
    expect(document.querySelectorAll('.domain-card')).toHaveLength(24);
    expect(document.querySelectorAll('.domain-card .page-chip[data-tab-id]')).toHaveLength(239);
  });
});

describe('search relevance and keyword highlights', () => {
  const tabs = [
    tab({ id: 1, url: 'https://work.test/team/plan?token=hidden#private', title: 'Team board' }),
    tab({ id: 2, url: 'https://plan.test/home', title: 'Home' }),
    tab({ id: 3, url: 'https://work.test/1', title: 'Plan ahead' }),
    tab({ id: 4, url: 'https://work.test/2', title: 'PLAN' }),
    tab({ id: 5, url: 'https://work.test/1', title: 'Plan ahead' }),
  ];
  const ids = document => [...document.querySelectorAll('.search-results-card .page-chip')]
    .map(row => Number(row.dataset.tabId));

  function setupSearch(document) {
    const win = document.defaultView;
    // jsdom implements StaticRange but does not paint CSS highlights.
    win.CSS = { highlights: new Map() };
    win.Highlight = Set;
    const input = document.getElementById('tabSearch');
    input.focus();
    return {
      input,
      search: value => fireEvent.input(input, { target: { value } }),
      hits: () => [...(win.CSS.highlights.get('tab-match') || [])].map(range =>
        range.startContainer.data.slice(range.startOffset, range.endOffset)),
    };
  }

  test('ranks exact titles, partial titles, domains and paths, with stable ties and exact Enter targeting', async () => {
    const { document, chrome } = await loadDashboard({ tabs });
    const { input, search, hits } = setupSearch(document);
    search('pLaN');
    expect(ids(document)).toEqual([4, 3, 5, 2, 1]);
    expect(hits()).toEqual(['PLAN', 'Plan', 'Plan', 'Plan', 'plan']);
    expect(document.querySelector('[data-tab-id="1"] .chip-site').textContent).toBe('work.test/team/plan');
    expect(input.getAttribute('aria-activedescendant')).toBe('search-tab-4');
    fireEvent.keyDown(input, { key: 'Enter' });
    await flushAsyncWork();
    expect(chrome.tabs.update).toHaveBeenCalledExactlyOnceWith(4, { active: true });
  });

  test('matches all words across fields, reorders reused rows, and clears path context and highlights', async () => {
    const { document } = await loadDashboard({ tabs });
    const { input, search, hits } = setupSearch(document);
    search('plan');
    const row = document.querySelector('[data-tab-id="1"]');
    search('team   plan');
    expect(ids(document)).toEqual([1]);
    expect(hits()).toEqual(['Team', 'team', 'plan']);
    search('team');
    expect(document.querySelector('[data-tab-id="1"]')).toBe(row);
    expect(row.querySelector('.chip-site').textContent).toBe('Work Test');
    expect(hits()).toEqual(['Team']);
    search('plan   WORK');
    expect(ids(document)).toEqual([3, 4, 5, 1]);
    search('token');
    expect(ids(document)).toEqual([1]);
    expect(row.textContent).not.toContain('hidden');
    expect(hits()).toEqual([]);
    search('plan');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(hits()).toEqual([]);
    expect(document.querySelector('.domain-card')).toBeTruthy();
  });

  test('treats punctuation as literal text and highlights all occurrences without rewriting the title', async () => {
    const title = '周报 [A+B] <b> 周报';
    const { document } = await loadDashboard({ tabs: [tab({ id: 1, url: 'https://work.test/', title })] });
    const { search, hits } = setupSearch(document);
    search('周报 [a+b] <b>');
    expect(hits()).toEqual(['周报', '周报', '[A+B]', '<b>']);
    const text = document.querySelector('.search-results-card .chip-text');
    expect(text.textContent).toBe(title);
    expect(text.querySelector('b')).toBeNull();
    search('no match');
    expect(hits()).toEqual([]);
  });

  test('ranks Saved groups by their strongest match and isolates archive highlights', async () => {
    const deferred = [
      { id: 'a', title: 'Plan notes', url: 'https://docs.test/1' },
      { id: 'b', title: 'Plan ahead', url: 'https://docs.test/2' },
      { id: 'c', title: 'Plan', url: 'https://work.test/1' },
      { id: 'd', title: 'Old Plan', url: 'https://old.test/', completed: true },
    ].map(item => ({ ...item, savedAt: reviewNow.toISOString() }));
    const { document } = await loadDashboard({ tabs, deferred });
    const { search, hits } = setupSearch(document);
    search('plan');
    fireEvent.click(document.querySelector('[data-filter="saved"]'));
    await flushAsyncWork();
    expect(document.querySelectorAll('.saved-card')).toHaveLength(2);
    expect(document.querySelector('.deferred-item').dataset.deferredId).toBe('c');
    expect(hits()).toEqual(['Plan', 'Plan', 'Plan']);
    search('');
    fireEvent.click(document.getElementById('archiveToggle'));
    fireEvent.input(document.getElementById('archiveSearch'), { target: { value: 'old' } });
    expect(hits()).toEqual(['Old']);
    fireEvent.click(document.querySelector('[data-filter="open"]'));
    expect(hits()).toEqual([]);
  });
});

describe('recent results and tab previews', () => {
  const url = 'https://github.com/team/repo/pull/42';
  const title = '修复批量导入 <draft> & 保留用户选择 · Pull Request #42 · team/repo';

  test('uses access time only after relevance, with stable ties and unknown times last', async () => {
    const now = Date.now();
    const tabs = [undefined, now - 500, now - 100, now - 100, NaN, now + 60000].map((lastAccessed, id) =>
      tab({ id, title: 'Release notes', url: 'https://work.test/' + id, lastAccessed }));
    tabs.push(tab({ id: 6, title: 'Notes', url: 'https://work.test/6', lastAccessed: now - 1000 }));
    tabs.push(tab({ id: 7, title: 'Home', url: 'https://notes.test/', lastAccessed: now }));
    const { document } = await loadDashboard({ tabs });
    const input = document.getElementById('tabSearch');
    const rows = () => [...document.querySelectorAll('.page-chip[data-tab-id]')].map(row => Number(row.dataset.tabId));
    const original = rows();
    fireEvent.input(input, { target: { value: 'notes' } });
    expect(rows()).toEqual([6, 2, 3, 1, 0, 4, 5, 7]);
    fireEvent.input(input, { target: { value: '' } });
    expect(rows()).toEqual(original);
  });

  test('a new search remembers a switch without moving an active selection or saving history', async () => {
    const { document, tabListeners, chrome } = await loadDashboard({
      tabs: [1, 2].map(id => tab({ id, title, url, windowId: id })),
    });
    const input = document.getElementById('tabSearch');
    input.focus();
    fireEvent.input(input, { target: { value: '批量' } });
    tabListeners.onActivated({ tabId: 2 });
    expect(document.querySelector('.is-search-current').dataset.tabId).toBe('1');
    fireEvent.input(input, { target: { value: '批量导入' } });
    expect(document.querySelector('.is-search-current').dataset.tabId).toBe('2');
    fireEvent.keyDown(input, { key: 'Enter' });
    await flushAsyncWork();
    expect(chrome.tabs.update).toHaveBeenCalledExactlyOnceWith(2, { active: true });
    expect(chrome.storage.local.set).not.toHaveBeenCalled();
  });

  test('preview uses the full original title as text and does not expose URL parameters', async () => {
    vi.useFakeTimers();
    const { document, chrome } = await loadDashboard({ tabs: [tab({
      id: 1, title, url: 'https://name:pass@github.com/team/repo/pull/42?token=test#fragment',
    })] });
    const tip = document.getElementById('tabPreview');
    const target = document.querySelector('.chip-target');
    expect(target.textContent).toContain('team/repo PR #42');
    fireEvent.pointerOver(target.querySelector('.chip-text'));
    vi.advanceTimersByTime(200);
    expect(tip.hidden).toBe(true);
    vi.advanceTimersByTime(300);
    expect(tip.hidden).toBe(false);
    expect(tip.querySelector('strong').textContent).toBe(title);
    expect(tip.querySelector('draft')).toBeNull();
    expect(tip.querySelector('span').textContent).toBe(url);
    expect(target.getAttribute('aria-describedby')).toBe(tip.id);
    fireEvent.pointerOut(target, { relatedTarget: document.querySelector('.chip-close') });
    expect(tip.hidden).toBe(true);
    expect(target.hasAttribute('aria-describedby')).toBe(false);
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

  test('dismisses a preview on Escape, scroll or query change and cancels a quick pass', async () => {
    vi.useFakeTimers();
    const { document } = await loadDashboard({ tabs: [tab({ id: 1, title, url })] });
    const target = document.querySelector('.chip-target');
    const tip = document.getElementById('tabPreview');
    target.focus();
    vi.advanceTimersByTime(500);
    expect(tip.hidden).toBe(false);
    fireEvent.keyDown(target, { key: 'Escape' });
    expect(tip.hidden).toBe(true);
    expect(document.activeElement).toBe(target);
    fireEvent.pointerOver(target);
    fireEvent.pointerOut(target);
    vi.advanceTimersByTime(500);
    expect(tip.hidden).toBe(true);
    fireEvent.pointerOver(target);
    vi.advanceTimersByTime(500);
    expect(tip.hidden).toBe(false);
    fireEvent.scroll(document.defaultView);
    expect(tip.hidden).toBe(true);
    fireEvent.pointerOver(target);
    fireEvent.input(document.getElementById('tabSearch'), { target: { value: 'other' } });
    vi.advanceTimersByTime(500);
    expect(tip.hidden).toBe(true);
  });
});

describe('keyboard search navigation', () => {
  const url = 'https://work.test/notes';
  const tabs = [
    tab({ id: 1, url, title: 'Notes', index: 1 }),
    tab({ id: 2, url, title: 'Notes', index: 4, windowId: 9, discarded: true }),
    tab({ id: 3, url: 'https://plan.test/', title: 'Other notes' }),
  ];
  function searchFor(document, value = 'notes') {
    const search = document.getElementById('tabSearch');
    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    fireEvent.input(search, { target: { value } });
    return search;
  }

  test('selects the first result and reaches the exact same-URL copy without moving focus out of search', async () => {
    const { chrome, document } = await loadDashboard({ tabs });
    const search = searchFor(document);
    const current = () => document.querySelector('.is-search-current').dataset.tabId;
    expect(current()).toBe('1');
    fireEvent.keyDown(search, { key: 'ArrowUp' });
    expect(current()).toBe('3');
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(current()).toBe('1');
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(current()).toBe('2');
    expect(document.activeElement).toBe(search);
    expect(document.getElementById(search.getAttribute('aria-activedescendant')))
      .toBe(document.querySelector('[data-tab-id="2"] .chip-target'));
    fireEvent.keyDown(search, { key: 'Enter' });
    await flushAsyncWork();
    expect(chrome.tabs.update).toHaveBeenCalledExactlyOnceWith(2, { active: true });
    expect(chrome.windows.update).toHaveBeenCalledExactlyOnceWith(9, { focused: true });
  });

  test('Enter uses the current filter and a changed query starts from its own first result', async () => {
    const { chrome, document } = await loadDashboard({ tabs });
    const search = searchFor(document);
    fireEvent.click(document.querySelector('[data-filter="sleeping"]'));
    fireEvent.keyDown(search, { key: 'Enter' });
    await flushAsyncWork();
    expect(chrome.tabs.update).toHaveBeenCalledExactlyOnceWith(2, { active: true });
    fireEvent.click(document.querySelector('[data-filter="open"]'));
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.input(search, { target: { value: 'work.test' } });
    expect(document.querySelector('.is-search-current').dataset.tabId).toBe('1');
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(search.value).toBe('');
    expect(search.hasAttribute('aria-activedescendant')).toBe(false);
    expect(document.querySelector('.is-search-current')).toBeNull();
  });

  test('ignores composition, modified keys, repeated Enter, empty matches and controls outside search', async () => {
    const { chrome, document } = await loadDashboard({ tabs });
    const search = searchFor(document);
    fireEvent.keyDown(search, { key: 'ArrowDown', isComposing: true });
    fireEvent.keyDown(search, { key: 'ArrowDown', shiftKey: true });
    fireEvent.keyDown(search, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(search, { key: 'Enter', repeat: true });
    fireEvent.keyDown(search, { key: 'Enter', altKey: true });
    fireEvent.keyDown(search, { key: 'Escape', isComposing: true });
    expect(document.querySelector('.is-search-current').dataset.tabId).toBe('1');
    const close = document.querySelector('.chip-close');
    close.focus();
    fireEvent.keyDown(close, { key: 'Enter' });
    expect(search.hasAttribute('aria-activedescendant')).toBe(false);
    search.focus();
    fireEvent.input(search, { target: { value: 'no matches' } });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(document.querySelector('.is-search-current')).toBeNull();
    await flushAsyncWork();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
  });

  test('moves selection with the pointer and reveals the default result on refocus only when it is covered', async () => {
    const { document } = await loadDashboard({ tabs });
    const search = searchFor(document);
    const first = document.querySelector('[data-tab-id="1"]');
    const second = document.querySelector('[data-tab-id="2"]');
    const move = new document.defaultView.Event('pointermove', { bubbles: true });
    Object.defineProperty(move, 'movementY', { value: 4 });
    fireEvent(second.querySelector('.chip-text'), move);
    expect(document.querySelector('.is-search-current')).toBe(second);
    fireEvent.keyDown(search, { key: 'ArrowUp' });
    expect(document.querySelector('.is-search-current')).toBe(first);
    const reveal = first.scrollIntoView = vi.fn();
    vi.spyOn(document.querySelector('header'), 'getBoundingClientRect').mockReturnValue({ bottom: 100 });
    vi.spyOn(first, 'getBoundingClientRect')
      .mockReturnValueOnce({ top: 150, bottom: 190 })
      .mockReturnValueOnce({ top: 80, bottom: 120 });
    search.blur();
    search.focus();
    expect(reveal).not.toHaveBeenCalled();
    search.blur();
    search.focus();
    expect(reveal).toHaveBeenCalledExactlyOnceWith({ block: 'nearest' });
  });

  test('keeps the selected ID through a layout change and refuses a stale result', async () => {
    const { chrome, document, setTabs } = await loadDashboard({ tabs });
    const search = searchFor(document);
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    document.documentElement.style.setProperty('--columns', '2');
    fireEvent(document.defaultView, new document.defaultView.Event('resize'));
    expect(document.querySelector('.is-search-current').dataset.tabId).toBe('2');
    setTabs([tabs[0], { ...tabs[1], url: 'https://other.test/moved', title: 'Moved' }]);
    fireEvent.keyDown(search, { key: 'Enter' });
    await flushAsyncWork();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(document.querySelector('.is-search-current').dataset.tabId).toBe('1');
  });

  test('opens the selected Saved link, ignoring hidden open rows and archived items', async () => {
    const saved = { id: 'a', title: 'Saved notes', url, savedAt: reviewNow.toISOString() };
    const { chrome, document } = await loadDashboard({ tabs, deferred: [
      saved, { ...saved, id: 'b', url: url + '/2' }, { ...saved, id: 'c', completed: true },
    ] });
    const search = searchFor(document);
    fireEvent.click(document.querySelector('[data-filter="saved"]'));
    await flushAsyncWork();
    expect(search.getAttribute('aria-controls')).toBe('deferredList');
    const open = vi.spyOn(document.querySelector('[data-deferred-id="b"] .deferred-title'), 'click').mockImplementation(() => {});
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(open).toHaveBeenCalledOnce();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(document.querySelectorAll('.is-search-current')).toHaveLength(1);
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
    expect([...document.querySelectorAll('[data-filter] .num')].map(el => el.textContent)).toEqual(['3', '1', '2', '1', '0']);
    expect(ids(document)).toEqual([10, 30]);
    select(document, 'duplicates');
    expect(ids(document)).toEqual([10, 20]);
    expect([...document.querySelectorAll('.chip-domain')].map(el => el.textContent))
      .toEqual(['Window 1 · Tab 4', 'Window 2 · Tab 2']);
    expect(document.querySelector('.free-memory, [data-action="dedup-keep-one"]')).toBeNull();
    const review = document.querySelector('[data-action="dedup-all-keep-one"]');
    expect(review.textContent).toBe('Review duplicates');
    expect(review.title).toBe('1 extra tab to review');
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
    openReview(document);
    await actOnReview(document, 11, 'Close');
    select(document, 'open');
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

describe('inline duplicate tabs', () => {
  const url = 'https://work.test/notes?x=1&y=2';
  const copies = [
    tab({ id: 11, title: 'Notes', url, windowId: 5, index: 3 }),
    tab({ id: 12, title: 'Notes', url, windowId: 8, index: 0 }),
    tab({ id: 13, title: 'Notes', url, windowId: 8, index: 1 }),
  ];
  const badge = document => document.querySelector('button.chip-dupe-badge');
  const inlineIds = document => [...document.querySelectorAll('.page-chip[data-inline-copy]')].map(el => el.dataset.tabId);

  test('expands the existing row into exact copies and collapses without activating any tab', async () => {
    const { chrome, document } = await loadDashboard({ tabs: copies });
    expect(badge(document).getAttribute('aria-expanded')).toBe('false');
    expect(badge(document).parentElement.closest('button')).toBeNull();
    fireEvent.click(badge(document));
    expect(inlineIds(document)).toEqual(['11', '12', '13']);
    expect(document.querySelectorAll('.page-chip[data-tab-id]')).toHaveLength(3);
    expect(document.querySelectorAll('.chip-dupe-badge')).toHaveLength(1);
    expect(badge(document).getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(badge(document));
    expect([...document.querySelectorAll('.chip-domain')].map(el => el.textContent))
      .toEqual(['Window 1 · Tab 4', 'Window 2 · Tab 1', 'Window 2 · Tab 2']);
    fireEvent.click(badge(document));
    await flushAsyncWork();
    expect(inlineIds(document)).toEqual([]);
    expect(document.querySelectorAll('.page-chip[data-tab-id]')).toHaveLength(1);
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

  test('focuses, closes and saves only the requested copy, retaining expansion until one remains', async () => {
    const { chrome, document, storage } = await loadDashboard({ tabs: copies });
    fireEvent.click(badge(document));
    fireEvent.click(document.querySelector('[data-tab-id="13"] .chip-target'));
    await flushAsyncWork();
    expect(chrome.tabs.update).toHaveBeenCalledExactlyOnceWith(13, { active: true });
    expect(chrome.windows.update).toHaveBeenCalledWith(8, { focused: true });
    fireEvent.click(document.querySelector('[data-tab-id="11"] .chip-close'));
    await flushAsyncWork();
    expect(chrome.tabs.remove).toHaveBeenCalledExactlyOnceWith(11);
    expect(inlineIds(document)).toEqual(['12', '13']);
    expect(badge(document).textContent).toBe('(2x)');
    fireEvent.click(document.querySelector('[data-tab-id="13"] .chip-save'));
    await flushAsyncWork();
    expect(chrome.tabs.remove.mock.calls).toEqual([[11], [13]]);
    expect(storage.deferred).toMatchObject([{ url, title: 'Notes' }]);
    expect(inlineIds(document)).toEqual([]);
    expect(badge(document)).toBeNull();
    expect(document.querySelector('.page-chip[data-tab-id]').dataset.tabId).toBe('12');
  });

  test('a duplicate URL occupies one overflow slot and stays expanded across searches and filters', async () => {
    const others = Array.from({ length: 6 }, (_, i) => tab({ id: i + 1, url: 'https://work.test/' + i }));
    const { document } = await loadDashboard({ tabs: [...others, ...copies] });
    fireEvent.click(document.querySelector('[data-action="expand-chips"]'));
    fireEvent.click(badge(document));
    expect(inlineIds(document)).toEqual(['11', '12', '13']);
    fireEvent.click(document.querySelector('[data-action="collapse-chips"]'));
    expect(document.querySelector('[data-action="expand-chips"]').textContent).toContain('Show 1 more');
    fireEvent.click(document.querySelector('[data-action="expand-chips"]'));
    fireEvent.input(document.getElementById('tabSearch'), { target: { value: 'Notes' } });
    expect(document.querySelectorAll('.search-results-card .page-chip')).toHaveLength(3);
    expect(badge(document)).toBeNull();
    fireEvent.click(document.querySelector('[data-action="clear-tab-search"]'));
    fireEvent.click(document.querySelector('[data-filter="duplicates"]'));
    expect(document.querySelectorAll('.page-chip[data-tab-id]')).toHaveLength(3);
    expect(badge(document)).toBeNull();
    fireEvent.click(document.querySelector('[data-filter="open"]'));
    expect(inlineIds(document)).toEqual(['11', '12', '13']);
    expect(document.querySelector('.domain-card').hasAttribute('data-expanded')).toBe(true);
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
        tab({ id: 2, url: 'https://alpha.test/article', title: 'Alpha article', lastAccessed: Date.now() }),
        tab({ id: 3, url: 'https://beta.test/research', title: 'Beta research' }),
        tab({ id: 4, url: 'https://beta.test/research', title: 'Beta research' }),
        tab({ id: 5, url: 'https://beta.test/research', title: 'Beta research' }),
        tab({ id: 6, url: 'https://gamma.test/unique', title: 'Gamma note' }),
      ],
    });
    const page = within(document.body);

    fireEvent.click(document.querySelector('[data-filter="duplicates"]'));
    fireEvent.click(page.getByRole('button', { name: /Review duplicates/i }));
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

  test('keeps Review separate from All tabs and excludes protected pages and Homepages', async () => {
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

    expect(page.queryByRole('region', { name: 'Review' })).toBeNull();
    expect(document.querySelector('[data-filter="review"] .num').textContent).toBe('2');
    const queue = openReview(document);
    expect([...queue.querySelectorAll('.review-tab-title')].map(el => el.textContent)).toEqual(['Old design', 'Old flow']);
    expect(within(queue).getByText('Last opened 9 days ago')).toBeTruthy();
    expect(document.getElementById('openTabsSection').style.display).toBe('none');
    fireEvent.click(document.querySelector('[data-filter="open"]'));
    expect(page.queryByRole('region', { name: 'Review' })).toBeNull();
    expect(document.querySelector('.domain-card')).toBe(firstDomainCard);
  });

  test('shows stale tabs and keeps a single URL for 30 days', async () => {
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
    openReview(document);
    const expandedReview = page.getByRole('region', { name: /^review$/i });
    expect(within(expandedReview).getByRole('button', { name: 'Old design' })).toBeTruthy();
    expect(within(expandedReview).getByRole('button', { name: 'Old flow' })).toBeTruthy();
    expect(within(expandedReview).queryByRole('button', { name: 'Current design' })).toBeNull();
    expect(document.querySelector('.domain-card') === firstDomainCard).toBe(true);

    const refreshedQueue = page.getByRole('region', { name: /^review$/i });
    const snoozeButton = within(refreshedQueue.querySelector('[data-review-row-id="1"]')).getByRole('button', { name: 'Keep for 30 days' });
    fireEvent.click(snoozeButton);
    await flushAsyncWork();

    expect(within(page.getByRole('region', { name: /^review$/i })).queryByRole('button', { name: 'Old design' })).toBeNull();
    expect(within(page.getByRole('region', { name: /^review$/i })).getByRole('button', { name: 'Old flow' })).toBeTruthy();
    const [[{ reviewSnoozesByUrl }]] = chrome.storage.local.set.mock.calls.slice(-1);
    expect(Object.keys(reviewSnoozesByUrl).sort()).toEqual([
      'https://www.figma.com/file/old-design',
    ].sort());
  });

  test('shows suggestions from all domains in order of inactivity', async () => {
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
    const reviewQueue = openReview(document);
    const labels = [...reviewQueue.querySelectorAll('.review-tab-title')].map(item => item.textContent);
    expect(labels).toEqual(['Seven', 'Six', 'Five', 'Four', 'Three', 'Two', 'One']);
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

describe('live tab updates', () => {
  const first = tab({ id: 1, title: 'Plan A', url: 'https://work.test/a', index: 0 });
  const second = tab({ id: 2, title: 'Plan B', url: 'https://other.test/b', index: 1 });
  const settle = () => vi.advanceTimersByTimeAsync(100);
  const chip = (document, id) => document.querySelector(`.page-chip[data-tab-id="${id}"]`);

  test('coalesces window and navigation events, keeps unrelated cards, and never writes', async () => {
    vi.useFakeTimers();
    const { chrome, document, setTabs, tabListeners } = await loadDashboard({ tabs: [first, second] });
    const original = chip(document, 1);
    const third = { ...second, id: 3, windowId: 7, url: 'https://third.test/' };
    chrome.tabs.query.mockClear();
    setTabs([first, { ...second, title: 'Updated' }, third]);
    tabListeners.onCreated(third);
    tabListeners.onDetached(2, {});
    tabListeners.onAttached(2, {});
    tabListeners.onMoved(2, {});
    tabListeners.onUpdated(2, { title: 'Updated' });
    expect(chrome.tabs.query).not.toHaveBeenCalled();
    await settle();
    expect(chrome.tabs.query).toHaveBeenCalledTimes(1);
    expect(chip(document, 1)).toBe(original);
    expect(chip(document, 2).textContent).toContain('Updated');
    expect(chip(document, 3)).toBeTruthy();
    expect(document.getElementById('statTabs').textContent).toBe('3');
    setTabs([first, { ...second, url: first.url }]);
    tabListeners.onRemoved(3, {});
    tabListeners.onUpdated(2, { url: first.url });
    await settle();
    expect(document.querySelectorAll('.domain-card')).toHaveLength(1);
    expect(document.querySelector('[data-filter="duplicates"] .num').textContent).toBe('2');
    expect(document.querySelector('.chip-dupe-badge').textContent).toBe('(2x)');
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(chrome.tabs.discard).not.toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(chrome.storage.local.set).not.toHaveBeenCalled();
  });

  test('ignores unsupported changes, preserves the last good read, and retries a transient failure once', async () => {
    vi.useFakeTimers();
    const { chrome, document, setTabs, tabListeners } = await loadDashboard({ tabs: [first] });
    chrome.tabs.query.mockClear();
    tabListeners.onUpdated(1, { favIconUrl: 'other' });
    await settle();
    expect(chrome.tabs.query).not.toHaveBeenCalled();
    setTabs([second]);
    chrome.tabs.query.mockRejectedValueOnce(new Error('unavailable'));
    tabListeners.onReplaced(2, 1);
    await settle();
    expect(chip(document, 1)).toBeTruthy();
    await vi.advanceTimersByTimeAsync(1500);
    expect(chip(document, 2)).toBeTruthy();
    expect(chrome.tabs.query).toHaveBeenCalledTimes(2);
  });

  test('suspends hidden pages, including in-flight reads, and reconciles once on return', async () => {
    vi.useFakeTimers();
    const { chrome, document, setTabs, tabListeners } = await loadDashboard({ tabs: [first] });
    const visibility = hidden => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
      fireEvent(document, new document.defaultView.Event('visibilitychange'));
    };
    let finish;
    chrome.tabs.query.mockClear().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    tabListeners.onCreated(second);
    await settle();
    visibility(true);
    setTabs([second]);
    tabListeners.onRemoved(1);
    finish([]);
    await settle();
    expect(chip(document, 1)).toBeTruthy();
    expect(chrome.tabs.query).toHaveBeenCalledTimes(1);
    visibility(false);
    await settle();
    expect(chip(document, 1)).toBeNull();
    expect(chip(document, 2)).toBeTruthy();
    expect(chrome.tabs.query).toHaveBeenCalledTimes(2);
  });

  test('retains search selection and updates sleeping, active and pinned states without changing filters', async () => {
    vi.useFakeTimers();
    const { document, setTabs, tabListeners } = await loadDashboard({ tabs: [first, second] });
    const input = document.getElementById('tabSearch');
    input.focus();
    fireEvent.input(input, { target: { value: 'plan' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    setTabs([{ ...second, title: 'Revised plan', discarded: true }, { ...first, active: true }]);
    tabListeners.onUpdated(2, { discarded: true });
    tabListeners.onActivated({ tabId: 1 });
    await settle();
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('plan');
    expect(document.querySelector('.is-search-current')).toBe(chip(document, 2));
    expect(chip(document, 1).classList.contains('is-active-tab')).toBe(true);
    expect(chip(document, 2).classList.contains('is-sleeping-tab')).toBe(true);
    fireEvent.click(document.querySelector('[data-filter="sleeping"]'));
    setTabs([{ ...first, pinned: true }, second]);
    tabListeners.onUpdated(1, { pinned: true });
    tabListeners.onUpdated(2, { discarded: false });
    await settle();
    expect(document.querySelector('[aria-pressed="true"]').dataset.filter).toBe('sleeping');
    expect(document.querySelector('.tab-search-empty')).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.click(document.querySelector('[data-filter="open"]'));
    expect(document.querySelector('[data-action="free-memory-all"]').textContent).toContain('Sleep 1');
  });

  test('keeps filtered columns and focused titles stable when other domains disappear', async () => {
    vi.useFakeTimers();
    const sleeping = [first, second].map(t => ({ ...t, discarded: true }));
    const { document, setTabs, tabListeners } = await loadDashboard({ tabs: sleeping });
    document.documentElement.style.setProperty('--columns', '2');
    fireEvent.click(document.querySelector('[data-filter="sleeping"]'));
    const button = chip(document, 2).querySelector('.chip-target');
    const column = button.closest('.tab-column');
    button.focus();
    setTabs([sleeping[1]]);
    tabListeners.onRemoved(1);
    await settle();
    expect(chip(document, 2).closest('.tab-column')).toBe(column);
    expect(document.activeElement).toBe(button);
    setTabs([{ ...sleeping[1], title: 'Updated' }]);
    tabListeners.onUpdated(2, { title: 'Updated' });
    await settle();
    expect(document.activeElement).toBe(chip(document, 2).querySelector('.chip-target'));
    expect(document.activeElement.textContent).toContain('Updated');
  });

  test('refreshes counters without replacing Saved rows or moving keyboard focus', async () => {
    vi.useFakeTimers();
    const saved = { id: '1', title: 'Saved item', url: first.url, savedAt: reviewNow.toISOString() };
    const { document, chrome, setTabs, tabListeners } = await loadDashboard({ tabs: [first], deferred: [saved] });
    fireEvent.click(document.querySelector('[data-filter="saved"]'));
    await flushAsyncWork();
    const link = document.querySelector('.deferred-title');
    link.focus();
    chrome.storage.local.get.mockClear();
    setTabs([first, second]);
    tabListeners.onCreated(second);
    await settle();
    expect(document.getElementById('statTabs').textContent).toBe('2');
    expect(document.activeElement).toBe(link);
    expect(chrome.storage.local.get).not.toHaveBeenCalled();
    expect(chrome.storage.local.set).not.toHaveBeenCalled();
  });

  test('keeps expanded copies and duplicate decisions synchronized across window moves', async () => {
    vi.useFakeTimers();
    const copy = { ...second, url: first.url };
    const { document, setTabs, tabListeners } = await loadDashboard({ tabs: [first, copy] });
    fireEvent.click(document.querySelector('.chip-dupe-badge'));
    setTabs([first, { ...copy, windowId: 4, index: 3 }]);
    tabListeners.onAttached(2);
    await settle();
    expect(chip(document, 2).textContent).toContain('Window 2 · Tab 4');
    fireEvent.click(document.querySelector('[data-filter="duplicates"]'));
    fireEvent.click(document.querySelector('[data-action="dedup-all-keep-one"]'));
    await flushAsyncWork();
    const keep = '[data-action="keep-duplicate-tab"][data-tab-id="2"]';
    fireEvent.click(document.querySelector(keep));
    setTabs([first, copy, { ...copy, id: 3 }]);
    tabListeners.onCreated({ id: 3 });
    await settle();
    expect(document.querySelector(keep).getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelectorAll('.duplicate-review-tab')).toHaveLength(3);
    setTabs([first]);
    tabListeners.onRemoved(2);
    tabListeners.onRemoved(3);
    await settle();
    expect(document.getElementById('duplicateReviewModal').hidden).toBe(true);
    expect(document.querySelector('.container').inert).toBe(false);
  });
});

describe('Now playing', () => {
  const player = tab({ id: 10, title: 'Radio', url: 'https://radio.test/live', index: 0, audible: true });

  test('ignores Tab Out sound effects without hiding other audible tabs', async () => {
    vi.useFakeTimers();
    const dashboard = tab({ id: 1, title: 'Tab Out', url: 'chrome://newtab/', active: true });
    const { document, setTabs, tabListeners } = await loadDashboard({ tabs: [dashboard] });
    const strip = document.getElementById('playingTabs');
    const sounding = { ...dashboard, audible: true };
    setTabs([sounding]);
    tabListeners.onUpdated(dashboard.id, { audible: true }, sounding);
    await vi.advanceTimersByTimeAsync(100);
    expect(strip.hidden).toBe(true);

    setTabs([sounding, { ...sounding, id: 2, windowId: 2, url: extensionUrl },
      { ...player, title: 'Tab Out' }]);
    tabListeners.onCreated(player);
    await vi.advanceTimersByTimeAsync(100);
    expect(within(strip).getAllByRole('button').map(button => button.dataset.tabId)).toEqual(['10']);
  });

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
    vi.useFakeTimers();
    const { document, setTabs, tabListeners } = await loadDashboard({ tabs: [] });
    const strip = document.getElementById('playingTabs');
    expect(strip.hidden).toBe(true);

    async function change(patch) {
      const changed = { ...player, ...patch };
      setTabs([changed]);
      tabListeners.onUpdated(player.id, patch, changed);
      await vi.advanceTimersByTimeAsync(100);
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
    await vi.advanceTimersByTimeAsync(100);
    expect(strip.hidden).toBe(true);
    expect(strip.querySelector('button')).toBeNull();
  });

  test('ignores a stale audio query when a source is replaced mid-refresh', async () => {
    vi.useFakeTimers();
    const { chrome, document, setTabs, tabListeners } = await loadDashboard({ tabs: [] });
    let resolveFirst;
    chrome.tabs.query.mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve; }));
    tabListeners.onUpdated(player.id, { audible: true }, player);
    await vi.advanceTimersByTimeAsync(100);
    setTabs([{ ...player, id: 20, title: 'Replacement' }]);
    tabListeners.onReplaced(20, player.id);
    resolveFirst([player]);
    await vi.advanceTimersByTimeAsync(100);
    const strip = document.getElementById('playingTabs');
    expect(within(strip).getAllByRole('button').map(button => button.dataset.tabId)).toEqual(['20']);
  });
});

describe('dashboard close and Undo', () => {
  const a = tab({ id: 1, index: 1, windowId: 5, url: 'https://work.test/a', title: 'First' });
  const b = tab({ id: 2, index: 2, windowId: 5, url: 'https://work.test/b', title: 'Second' });
  const extraA = { ...a, id: 3, index: 4 };
  const extraB = { ...b, id: 4, index: 3 };
  const clickAction = async (document, name) => {
    fireEvent.click(document.querySelector(`[data-action="${name}"]`));
    await flushAsyncWork();
  };
  const middleClick = target => fireEvent(target, new target.ownerDocument.defaultView.MouseEvent('auxclick', {
    bubbles: true, cancelable: true, button: 1,
  }));

  test('middle click closes one precise copy, skips other buttons, and allows one background restore', async () => {
    const { document, chrome } = await loadDashboard({ tabs: [a, extraA] });
    for (const selector of ['.chip-dupe-badge', '.chip-close', '.chip-save']) {
      middleClick(document.querySelector(selector));
    }
    await flushAsyncWork();
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    await clickAction(document, 'toggle-copies');
    const target = document.querySelector('[data-tab-id="3"] .chip-text');
    expect(fireEvent.mouseDown(target, { button: 1 })).toBe(false);
    expect(middleClick(target)).toBe(false);
    middleClick(target);
    await flushAsyncWork();
    expect(chrome.tabs.remove).toHaveBeenCalledExactlyOnceWith(3);
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(document.getElementById('statTabs').textContent).toBe('1');
    const undo = document.getElementById('reviewUndoButton');
    fireEvent.click(undo);
    fireEvent.click(undo);
    await flushAsyncWork();
    expect(chrome.tabs.create).toHaveBeenCalledExactlyOnceWith({ url: a.url, index: 4, windowId: 5, active: false });
    expect(document.getElementById('statTabs').textContent).toBe('2');
  });

  test('middle click does nothing to a navigated search result or another copy', async () => {
    const { chrome, document, setTabs } = await loadDashboard({ tabs: [a, extraA] });
    fireEvent.input(document.getElementById('tabSearch'), { target: { value: 'First' } });
    setTabs([a, { ...extraA, pendingUrl: b.url }]);
    middleClick(document.querySelector('[data-tab-id="3"] .chip-target'));
    await flushAsyncWork();
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(document.getElementById('reviewUndoToast').hidden).toBe(true);
  });

  test('ordinary closes expire independently and Undo restores the live position and pin state', async () => {
    vi.useFakeTimers();
    const { chrome, document, setTabs } = await loadDashboard({ tabs: [a, b] });
    await clickAction(document, 'close-single-tab');
    vi.advanceTimersByTime(9500);
    setTabs([{ ...b, index: 0, pinned: true }]);
    await clickAction(document, 'close-single-tab');
    expect(document.getElementById('undoCount').hidden).toBe(false);
    vi.advanceTimersByTime(600);
    expect(document.getElementById('undoCount').hidden).toBe(true);
    await clickAction(document, 'undo-close');
    expect(chrome.tabs.create).toHaveBeenCalledExactlyOnceWith({ url: b.url, windowId: 5, index: 0, active: false, pinned: true });
    await clickAction(document, 'close-single-tab');
    vi.advanceTimersByTime(10000);
    expect(document.getElementById('reviewUndoToast').hidden).toBe(true);
    await clickAction(document, 'undo-close');
    expect(chrome.tabs.create).toHaveBeenCalledTimes(1);
  });

  test('never falls back to a regular window for a private URL', async () => {
    const { document, chrome } = await loadDashboard({ tabs: [{ ...a, incognito: true }] });
    await clickAction(document, 'close-single-tab');
    chrome.windows.get.mockRejectedValueOnce(new Error('Window gone'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await clickAction(document, 'undo-close');
    expect(chrome.tabs.create).not.toHaveBeenCalled();
    expect(document.getElementById('reviewUndoText').textContent).toContain('Retry');
  });

  test('Undo of a saved search result removes only the record created by that action', async () => {
    const { document, storage } = await loadDashboard({ tabs: [a] });
    fireEvent.input(document.getElementById('tabSearch'), { target: { value: 'work' } });
    await clickAction(document, 'defer-single-tab');
    expect(storage.deferred).toHaveLength(1);
    await clickAction(document, 'undo-close');
    expect(storage.deferred).toEqual([]);
    expect(document.querySelector('[data-filter="saved"] .num').textContent).toBe('0');
    expect(document.querySelectorAll('.search-results-card .page-chip')).toHaveLength(1);
  });

  test('Undo leaves a record requested by another dashboard intact', async () => {
    const first = await loadDashboard({ tabs: [a] });
    await clickAction(first.document, 'defer-single-tab');
    const second = await loadDashboard({ tabs: [extraA], deferred: first.storage.deferred });
    await clickAction(second.document, 'defer-single-tab');
    first.storage.deferred = structuredClone(second.storage.deferred);
    await clickAction(first.document, 'undo-close');
    expect(first.storage.deferred).toMatchObject([{ url: a.url }]);
  });

  test('batch Undo preserves order and retries only the entries that failed to reopen', async () => {
    const { document, chrome } = await loadDashboard({ tabs: [a, b, extraB, extraA] });
    await clickAction(document, 'dedup-keep-one');
    expect(chrome.tabs.remove).toHaveBeenCalledExactlyOnceWith([3, 4]);
    expect(document.getElementById('reviewUndoText').textContent).toBe('2 duplicates closed');
    chrome.tabs.create.mockRejectedValueOnce(new Error('Try later'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await clickAction(document, 'undo-close');
    expect(document.getElementById('statTabs').textContent).toBe('3');
    expect(document.getElementById('reviewUndoToast').hidden).toBe(false);
    await clickAction(document, 'undo-close');
    expect(chrome.tabs.create.mock.calls).toEqual([
      [{ url: b.url, windowId: 5, index: 3, active: false }],
      [{ url: a.url, windowId: 5, index: 3, active: false }],
      [{ url: b.url, windowId: 5, index: 3, active: false }],
    ]);
    expect(document.getElementById('statTabs').textContent).toBe('4');
    expect(document.getElementById('reviewUndoToast').hidden).toBe(true);
  });

  test('a failed duplicate cleanup never creates an Undo or opens new tabs', async () => {
    const { document, chrome } = await loadDashboard({ tabs: [a, extraA] });
    chrome.tabs.remove.mockRejectedValueOnce(new Error('Could not close'));
    await clickAction(document, 'dedup-keep-one');
    expect(document.getElementById('reviewUndoToast').hidden).toBe(true);
    await clickAction(document, 'undo-close');
    expect(chrome.tabs.create).not.toHaveBeenCalled();
  });

  test('Undo works inside duplicate review and returns to the dashboard on exit', async () => {
    const { document, chrome } = await loadDashboard({ tabs: [a, b, extraB, extraA] });
    fireEvent.click(document.querySelector('[data-filter="duplicates"]'));
    await clickAction(document, 'dedup-all-keep-one');
    await clickAction(document, 'close-duplicate-tab');
    const dialog = document.querySelector('[role="dialog"]');
    expect(within(dialog).getByRole('button', { name: 'Undo' })).toBeTruthy();
    await clickAction(document, 'undo-close');
    expect(chrome.tabs.create).toHaveBeenCalledExactlyOnceWith({ url: a.url, windowId: 5, index: 4, active: false });
    expect(dialog.querySelectorAll('.duplicate-review-tab')).toHaveLength(4);
    await clickAction(document, 'close-duplicate-review');
    expect(document.querySelector('body > #reviewUndoToast')).toBeTruthy();
  });
});

describe('Review filters and live suggestions', () => {
  const ids = document => [...document.querySelectorAll('.review-tab')].map(row => Number(row.dataset.reviewRowId));
  const segment = (document, key) => fireEvent.click(document.querySelector(`[data-segment="${key}"]`));
  const counter = document => document.querySelector('[data-filter="review"] .num').textContent;

  test('uses exact URLs, sorts copies first and applies the seven-day boundary only to inactive tabs', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const first = staleTab(1);
    const boundary = reviewNow.getTime() - 7 * 86400000;
    const { document, chrome } = await loadDashboard({ tabs: [
      first, staleTab(2, { url: first.url, lastAccessed: reviewNow.getTime() }),
      staleTab(3, { lastAccessed: boundary }), staleTab(4, { lastAccessed: boundary + 1 }),
      staleTab(5, { url: first.url + '?view=2' }), staleTab(6, { lastAccessed: undefined }),
      staleTab(7, { url: 'https://github.com/' }), staleTab(8, { url: 'https://github.com/' }),
      staleTab(9, { pendingUrl: 'https://new.test/' }),
    ] });
    openReview(document);
    expect(ids(document)).toEqual([1, 5, 3]);
    segment(document, 'copies');
    expect(ids(document)).toEqual([1]);
    expect(document.querySelector('.review-save')).toBeNull();
    segment(document, 'inactive');
    expect(ids(document)).toEqual([5, 3]);
    expect(counter(document)).toBe('3');
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

  test('compares only eligible extra copies and never exposes private address parts', async () => {
    const url = 'https://person:secret@work.test/path?key=value#notes';
    const { document, chrome } = await loadDashboard({ tabs: [
      tab({ id: 1, url, windowId: 1, title: 'Notes' }),
      tab({ id: 2, url, windowId: 2, pinned: true }),
      tab({ id: 3, url, index: 2, active: true }),
      tab({ id: 4, url, audible: true }),
    ] });
    openReview(document);
    expect(ids(document)).toEqual([1]);
    fireEvent.click(document.querySelector('.review-copy'));
    const details = document.querySelector('.review-comparison').textContent;
    expect(details).toContain('Window 1 · Tab 3 · Active');
    expect(details).toContain('https://work.test/path');
    expect(details).not.toMatch(/secret|key=value|#notes/);
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

  test.each(['gone', 'navigating', 'replaced', 'active', 'pinned', 'audible'])('refuses a changed duplicate pair (%s)', async change => {
    const keep = staleTab(1);
    const extra = staleTab(2, { url: keep.url });
    const { document, chrome, setTabs } = await loadDashboard({ tabs: [keep, extra] });
    openReview(document);
    const changed = change === 'navigating' ? { ...keep, pendingUrl: 'https://other.test' }
      : change === 'replaced' ? { ...keep, id: 3 } : keep;
    setTabs([...(change === 'gone' ? [] : [changed]), { ...extra, [change]: true }]);
    await actOnReview(document, 2, 'Close copy');
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(document.querySelector('.review-tab-error')).toBeTruthy();
  });

  test('search and keyboard selection stay scoped to the selected segment as tabs change', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const first = staleTab(1);
    const initial = [first, staleTab(2, { url: first.url }), staleTab(3), staleTab(4)];
    const { document, chrome, setTabs, tabListeners } = await loadDashboard({ tabs: initial });
    openReview(document);
    segment(document, 'inactive');
    const input = document.getElementById('tabSearch');
    input.focus();
    fireEvent.input(input, { target: { value: 'review' } });
    expect(ids(document)).toEqual([3, 4]);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    setTabs([...initial, staleTab(5)]);
    tabListeners.onCreated(staleTab(5));
    await vi.advanceTimersByTimeAsync(100);
    expect(ids(document)).toEqual([3, 4, 5]);
    expect(counter(document)).toBe('4');
    expect(input.getAttribute('aria-activedescendant')).toBe('search-review-4');
    fireEvent.keyDown(input, { key: 'Enter' });
    await flushAsyncWork();
    expect(chrome.tabs.update).toHaveBeenCalledExactlyOnceWith(4, { active: true });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.value).toBe('');
    expect(document.querySelector('[data-segment="inactive"]').getAttribute('aria-pressed')).toBe('true');
  });

  test('Keep and Undo affect only the chosen URL and never reopen a tab', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const first = staleTab(1);
    const { document, chrome, storage } = await loadDashboard({ tabs: [first, staleTab(2)] });
    openReview(document);
    await actOnReview(document, 1, 'Keep for 30 days');
    expect(ids(document)).toEqual([2]);
    const other = 'https://other.test/';
    storage.reviewSnoozesByUrl[other] = reviewNow.getTime() + 86400000;
    fireEvent.click(document.getElementById('reviewUndoButton'));
    await flushAsyncWork();
    expect(ids(document)).toEqual([1, 2]);
    expect(Object.keys(storage.reviewSnoozesByUrl)).toEqual([other]);
    expect(chrome.tabs.create).not.toHaveBeenCalled();
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

  test('Undo does not overwrite a later Keep from another dashboard', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const first = staleTab(1);
    const { document, storage } = await loadDashboard({ tabs: [first] });
    openReview(document);
    await actOnReview(document, 1, 'Keep for 30 days');
    const later = storage.reviewSnoozesByUrl[first.url] + 1000;
    storage.reviewSnoozesByUrl[first.url] = later;
    fireEvent.click(document.getElementById('reviewUndoButton'));
    await flushAsyncWork();
    expect(storage.reviewSnoozesByUrl[first.url]).toBe(later);
    expect(ids(document)).toEqual([]);
  });
});


describe('Review actions', () => {
  test('closes exactly the clicked URL copy and reopens it in its original position', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const first = staleTab(1);
    const second = staleTab(2, { url: first.url, title: 'Second copy', windowId: 2, index: 5 });
    const { document, chrome } = await loadDashboard({ tabs: [first, second] });
    openReview(document);
    await actOnReview(document, 2, 'Close copy');
    expect(chrome.tabs.remove.mock.calls).toEqual([[2]]);
    expect(document.querySelector('[data-review-row-id="1"]')).toBeTruthy();
    expect(document.querySelector('[data-review-row-id="2"]')).toBeNull();
    fireEvent.click(within(document.body).getByRole('button', { name: 'Undo' }));
    await flushAsyncWork();
    expect(chrome.tabs.create).toHaveBeenCalledExactlyOnceWith({ url: first.url, windowId: 2, index: 5, active: false });
    // Undo created the most recently accessed copy, so it is now the one retained.
    expect(document.querySelector('.review-tab').dataset.reviewRowId).toBe('1');
    fireEvent.click(document.querySelector('.review-copy'));
    expect(document.querySelector('.review-comparison div').textContent).toContain('Window 2 · Tab 6');
    expect(within(document.body).queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  test('focuses the clicked copy by ID without closing either copy', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const first = staleTab(1);
    const { document, chrome } = await loadDashboard({ tabs: [first, staleTab(2, { url: first.url, title: 'Other window', windowId: 2 })] });
    openReview(document);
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
    openReview(document);
    chrome.storage.local.set.mockRejectedValueOnce(new Error('Storage unavailable'));
    await actOnReview(document, 2, 'Keep for 30 days');
    expect(document.querySelector('[data-review-row-id="1"]')).toBeNull();
    expect(document.querySelector('[data-review-row-id="2"]')).toBeTruthy();
    expect(within(document.body).getByRole('alert').textContent).toMatch(/Storage unavailable/);
    await actOnReview(document, 2, 'Keep for 30 days');
    expect(storage.reviewSnoozesByUrl).toEqual({ [first.url]: reviewNow.getTime() + 30 * 86400000 });
    expect(document.querySelector('[data-review-row-id="1"]')).toBeNull();
    expect(document.querySelector('[data-review-row-id="2"]')).toBeNull();
    expect(document.querySelector('[data-review-row-id="3"]')).toBeTruthy();
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

  test('ignores a second click that lands on a different row after removal', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const { document, chrome } = await loadDashboard({ tabs: [staleTab(1), staleTab(2)] });
    openReview(document);
    await actOnReview(document, 1, 'Close');
    fireEvent.click(document.querySelector('.review-close'), { detail: 2 });
    await flushAsyncWork();
    expect(chrome.tabs.remove).toHaveBeenCalledExactlyOnceWith(1);
  });

  test('does not close a page when saving fails', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const { document, chrome, storage } = await loadDashboard({ tabs: [staleTab(1)] });
    openReview(document);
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
    openReview(document);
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
    openReview(document);
    await actOnReview(document, 1, 'Save & close');
    expect(storage.deferred).toEqual([existing]);
    fireEvent.click(within(document.body).getByRole('button', { name: 'Undo' }));
    await flushAsyncWork();
    expect(storage.deferred).toEqual([existing]);
  });

  test('expires an earlier close before the next and falls back when its window is gone', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const { document, chrome } = await loadDashboard({ tabs: [staleTab(1), staleTab(2, { windowId: 2 })] });
    openReview(document);
    await actOnReview(document, 1, 'Close');
    vi.advanceTimersByTime(9000);
    await actOnReview(document, 2, 'Close');
    vi.advanceTimersByTime(2000);
    chrome.windows.get.mockRejectedValueOnce(new Error('No window'));
    fireEvent.click(within(document.body).getByRole('button', { name: 'Undo' }));
    await flushAsyncWork();
    expect(chrome.tabs.create).toHaveBeenCalledExactlyOnceWith({ url: staleTab(2).url, active: false, windowId: 1 });
    // A freshly reopened tab has no seven-day history, so close it from All tabs.
    fireEvent.click(document.querySelector('[data-filter="open"]'));
    fireEvent.click(document.querySelector('[data-tab-id="3"] .chip-close'));
    await flushAsyncWork();
    vi.advanceTimersByTime(10000);
    expect(within(document.body).queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  test('retries Undo after a storage failure without reopening another copy', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const { document, chrome, storage } = await loadDashboard({ tabs: [staleTab(1)] });
    openReview(document);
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

  test('updates review membership after cleanup and restores the filtered list after search', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const tabs = [staleTab(1), staleTab(2, { url: 'https://second.test/a' }), staleTab(3, { url: 'https://third.test/a' }), staleTab(4, { url: 'https://fourth.test/a', lastAccessed: reviewNow.getTime() - 8 * 86400000 })];
    const { document, setTabs } = await loadDashboard({ tabs });
    openReview(document);
    setTabs([...tabs, staleTab(5, { url: 'https://new.test/a', lastAccessed: reviewNow.getTime() - 40 * 86400000 }), staleTab(6)]);
    await actOnReview(document, 1, 'Close');
    const queue = document.getElementById('reviewPanel');
    const ids = () => [...queue.querySelectorAll('.review-tab')].map(el => Number(el.dataset.reviewRowId));
    expect(ids()).toEqual([5, 2, 3, 6, 4]);
    const search = document.getElementById('tabSearch');
    fireEvent.input(search, { target: { value: 'anything' } });
    expect(within(queue).getByText('No matching tabs')).toBeTruthy();
    fireEvent.click(within(document.body).getByRole('button', { name: 'Clear search' }));
    expect(ids()).toEqual([5, 2, 3, 6, 4]);
  });

  test('refuses to close a candidate whose URL or protected state changed', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const { document, chrome, setTabs } = await loadDashboard({ tabs: [staleTab(1)] });
    openReview(document);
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

  test('prevents double clicks while closing and returns keyboard focus to the segment when complete', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const { document, chrome } = await loadDashboard({ tabs: [staleTab(1)] });
    openReview(document);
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
    expect(document.getElementById('openTabsSection').style.display).toBe('none');
    expect(document.activeElement.dataset.segment).toBe('all');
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
    openReview(document);
    await actOnReview(document, page.id, 'Save & close');
    expect(storage.deferred).toMatchObject([{ url: page.url, title: page.url }]);
  });
});

describe('cleanup protection and recovery', () => {
  const url = 'https://notes.test/report';
  const first = tab({ id: 1, url, lastAccessed: 100 });
  const second = tab({ id: 2, url, lastAccessed: 200 });
  const other = tab({ id: 3, url: 'https://notes.test/other' });
  const clean = '[data-action="dedup-keep-one"]';
  const review = '[data-action="dedup-all-keep-one"]';
  const sleep = '[data-action="free-memory-domain"]';
  const click = async (document, selector) => {
    fireEvent.click(document.querySelector(selector));
    await flushAsyncWork();
  };

  test.each(['active', 'pinned', 'audible'])('keeps a %s copy in another window even when older', async flag => {
    const { chrome, document } = await loadDashboard({ tabs: [{ ...first, windowId: 2, [flag]: true }, second] });
    await click(document, clean);
    expect(chrome.tabs.remove).toHaveBeenCalledExactlyOnceWith([2]);
  });

  test('keeps all protected copies and counts only eligible targets in every view', async () => {
    const { chrome, document } = await loadDashboard({ tabs: [
      { ...first, active: true }, { ...second, pinned: true }, { ...first, id: 3, audible: true },
      { ...first, id: 4, pendingUrl: other.url }, { ...first, id: 5 },
    ] });
    expect(document.querySelector(clean).textContent.trim()).toBe('1');
    expect(document.querySelector('[data-filter="review"] .num').textContent).toBe('1');
    await click(document, '[data-filter="duplicates"]');
    expect(document.querySelector(review).title).toMatch(/^1 extra tab /);
    await click(document, review);
    expect(document.querySelectorAll('.duplicate-protected')).toHaveLength(4);
    expect(document.querySelectorAll('[data-action="keep-duplicate-tab"]')).toHaveLength(0);
    await click(document, '[data-action="close-duplicate-tab"]');
    expect(chrome.tabs.remove).toHaveBeenCalledExactlyOnceWith(5);
    expect(document.querySelector('[data-filter="duplicates"] .num').textContent).toBe('4');
    expect(document.querySelector(review)).toBeNull();
    await click(document, '[data-filter="open"]');
    expect(document.querySelector(clean)).toBeNull();
  });

  test('keeps the most recently visited copy and does not close a newcomer', async () => {
    const { chrome, document, setTabs } = await loadDashboard({ tabs: [first, second] });
    setTabs([first, second, { ...first, id: 4 }]);
    await click(document, clean);
    expect(chrome.tabs.remove).toHaveBeenCalledExactlyOnceWith([1]);
  });

  test.each(['active', 'pinned', 'audible'])('skips a newly %s target at click time', async flag => {
    const { chrome, document, setTabs } = await loadDashboard({ tabs: [first, second] });
    setTabs([{ ...first, [flag]: true }, second]);
    await click(document, clean);
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

  test('does not close a dialog target after the keeper starts navigating', async () => {
    const { chrome, document, setTabs } = await loadDashboard({ tabs: [first, second] });
    await click(document, '[data-filter="duplicates"]');
    await click(document, review);
    setTabs([first, { ...second, pendingUrl: other.url }]);
    await click(document, '[data-action="close-duplicate-tab"]');
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(document.querySelector('#duplicateReviewModal').hidden).toBe(true);
  });

  test('protects other active dashboards and rechecks extras before closing', async () => {
    const tabs = [tab({ id: 1, url: extensionUrl, active: true }),
      tab({ id: 2, windowId: 2, url: extensionUrl, active: true }),
      tab({ id: 3, url: 'chrome://newtab/' }), tab({ id: 4, url: extensionUrl })];
    const { chrome, document, setTabs } = await loadDashboard({ tabs });
    setTabs(tabs.map(t => t.id === 3 ? { ...t, pinned: true } : t));
    await click(document, '[data-action="close-tabout-dupes"]');
    expect(chrome.tabs.remove).toHaveBeenCalledExactlyOnceWith([4]);
    expect(document.querySelector('#tabOutDupeBanner').style.display).toBe('none');
    await click(document, '#reviewUndoButton');
    expect(chrome.tabs.create).toHaveBeenCalledWith(expect.objectContaining({ url: extensionUrl, active: false }));
  });

  test('keeps dashboard cleanup available after a failed close without reporting success', async () => {
    vi.useFakeTimers();
    const { chrome, document, audioContext } = await loadDashboard({ tabs: [
      tab({ id: 1, url: extensionUrl, active: true }), tab({ id: 2, url: extensionUrl }),
    ] });
    chrome.tabs.remove.mockRejectedValueOnce(new Error('Rejected'));
    await click(document, '[data-action="close-tabout-dupes"]');
    vi.advanceTimersByTime(500);
    expect(document.querySelector('#tabOutDupeBanner').style.display).toBe('flex');
    expect(document.querySelector('#toastText').textContent).toBe('Could not close extra tabs');
    expect(audioContext).not.toHaveBeenCalled();
    expect(document.querySelector('#reviewUndoToast').hidden).toBe(true);
  });

  test.each(['reject', 'empty', 'unchanged', 'navigated'])('retries only unconfirmed sleep requests (%s)', async reason => {
    const { chrome, document } = await loadDashboard({ tabs: [first, other] });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    if (reason === 'reject') chrome.tabs.discard.mockRejectedValueOnce(new Error('Not allowed'));
    else chrome.tabs.discard.mockResolvedValueOnce({
      empty: undefined, unchanged: first, navigated: { ...first, url: other.url, discarded: true },
    }[reason]);
    await click(document, sleep);
    expect(document.querySelector('[data-filter="sleeping"] .num').textContent).toBe('1');
    expect(document.querySelector('[data-tab-id="1"]').classList.contains('is-sleeping-tab')).toBe(false);
    expect(document.querySelector('#toast').textContent).toContain('1 tab put to sleep · 1 skipped');
    await click(document, sleep);
    expect(chrome.tabs.discard.mock.calls).toEqual([[1], [3], [1]]);
    expect(document.querySelector('[data-filter="sleeping"] .num').textContent).toBe('2');
  });

  test('clears sleep feedback even if the follow-up query also fails', async () => {
    const { chrome, document } = await loadDashboard({ tabs: [first] });
    chrome.tabs.discard.mockImplementationOnce(async () => {
      chrome.tabs.query.mockRejectedValueOnce(new Error('Cannot refresh'));
      return undefined;
    });
    await click(document, sleep);
    expect(document.querySelector('[data-filter="sleeping"] .num').textContent).toBe('0');
    expect(document.querySelector('#toast').textContent).toContain('No tabs were put to sleep');
    await click(document, sleep);
    expect(chrome.tabs.discard).toHaveBeenCalledTimes(2);
  });

  test('undoes a close and then a whole batch in reverse order', async () => {
    vi.useFakeTimers();
    const { chrome, document } = await loadDashboard({ tabs: [first, second, other, { ...first, id: 4 }] });
    await click(document, clean);
    vi.advanceTimersByTime(9000);
    await click(document, '[data-tab-id="3"] .chip-close');
    expect(document.querySelector('#undoCount').textContent).toBe('2 actions');
    await click(document, '#reviewUndoButton');
    expect(document.querySelector('#reviewUndoText').textContent).toBe('2 duplicates closed');
    expect(document.querySelector('#undoCount').hidden).toBe(true);
    await click(document, '#reviewUndoButton');
    expect(chrome.tabs.create.mock.calls.map(([options]) => options.url)).toEqual([other.url, url, url]);
    expect(document.querySelector('#reviewUndoToast').hidden).toBe(true);
  });

  test('keeps separate Undo records for Keep and Save & close', async () => {
    vi.useFakeTimers({ now: reviewNow });
    const { document, storage } = await loadDashboard({ tabs: [staleTab(1), staleTab(2)] });
    openReview(document);
    await actOnReview(document, 1, 'Keep for 30 days');
    await actOnReview(document, 2, 'Save & close');
    await click(document, '#reviewUndoButton');
    expect(storage.deferred).toEqual([]);
    expect(storage.reviewSnoozesByUrl[staleTab(1).url]).toBeTruthy();
    await click(document, '#reviewUndoButton');
    expect(storage.reviewSnoozesByUrl).toEqual({});
  });
});
