'use strict';

// Groups point into the current snapshot. Needs Review takes its own snapshot.
let openTabs = [];
let domainGroups = [];
const cardSlots = new Map();

const {
  fetchOpenTabs, getRealTabs, getDuplicateTabGroups, tabLocation, canFreeMemoryFromTab,
  getFreeMemoryCandidates, getTabViews, groupTabs, focusTabById, focusTab, matchesCurrentUrl,
  getLiveTab, sleepTabsOptimistically
} = (() => {
  let tabQuerySequence = 0;
  let lastAppliedQuery = 0;

  const FREED_FEEDBACK_MS = 6000;
  const optimisticSleepUrls = new Map();
  const freedFeedbackUntilByTabId = new Map();
  let freedFeedbackTimer = null;

  function hasFreedFeedback(tabId, now = Date.now()) {
    const feedbackUntil = freedFeedbackUntilByTabId.get(tabId);
    return typeof feedbackUntil === 'number' && feedbackUntil > now;
  }

  function pruneExpiredFreedFeedback(now = Date.now()) {
    for (const [tabId, feedbackUntil] of freedFeedbackUntilByTabId) {
      if (feedbackUntil <= now) freedFeedbackUntilByTabId.delete(tabId);
    }
  }

  function syncOpenTabFeedbackFlags(now = Date.now()) {
    for (const tab of openTabs) {
      tab.freedByTabOut = tab.discarded && hasFreedFeedback(tab.id, now);
    }
  }

  function scheduleFreedFeedbackCleanup() {
    if (freedFeedbackTimer) {
      clearTimeout(freedFeedbackTimer);
      freedFeedbackTimer = null;
    }

    const now = Date.now();
    pruneExpiredFreedFeedback(now);

    let nextFeedbackUntil = Infinity;
    for (const feedbackUntil of freedFeedbackUntilByTabId.values()) {
      if (feedbackUntil > now) nextFeedbackUntil = Math.min(nextFeedbackUntil, feedbackUntil);
    }

    if (!Number.isFinite(nextFeedbackUntil)) return;

    freedFeedbackTimer = setTimeout(() => {
      freedFeedbackTimer = null;
      pruneExpiredFreedFeedback();
      syncOpenTabFeedbackFlags();
      updateVisibleTabStates();
      scheduleFreedFeedbackCleanup();
    }, Math.max(nextFeedbackUntil - now, 0) + 25);
  }

  function reconcileSleepTracking(chromeTabs, now = Date.now()) {
    const tabIds = new Set(chromeTabs.map(tab => tab.id).filter(id => id != null));

    for (const tabId of optimisticSleepUrls.keys()) {
      if (!tabIds.has(tabId)) optimisticSleepUrls.delete(tabId);
    }

    for (const tabId of freedFeedbackUntilByTabId.keys()) {
      if (!tabIds.has(tabId)) freedFeedbackUntilByTabId.delete(tabId);
    }

    pruneExpiredFreedFeedback(now);

    for (const tab of chromeTabs) {
      if (tab.id == null) continue;

      const expectedUrl = optimisticSleepUrls.get(tab.id);
      if (tab.active || (expectedUrl && !matchesCurrentUrl(tab, expectedUrl))) {
        optimisticSleepUrls.delete(tab.id);
        freedFeedbackUntilByTabId.delete(tab.id);
      } else if (tab.discarded) {
        optimisticSleepUrls.delete(tab.id);
      }
    }
  }

  /**
   * fetchOpenTabs()
   *
   * Rebuild the groups and counts from one Chrome snapshot. Returns whether
   * the rows changed, or null when no snapshot was applied.
   */
  async function fetchOpenTabs({ current = () => true } = {}) {
    const request = ++tabQuerySequence;
    let tabs;
    try {
      tabs = await chrome.tabs.query({});
    } catch {
      // A failed read is not an empty browser. Keep the last good snapshot.
      return null;
    }
    // A live refresh can lose a race to another event or an explicit action.
    if (!current() || request < lastAppliedQuery) return null;
    lastAppliedQuery = request;
    const previous = openTabs;
    const now = Date.now();
    const newtabUrl = chrome.runtime.getURL('index.html');
    reconcileSleepTracking(tabs, now);
    const windows = new Map();
    openTabs = tabs.map(tab => {
      if (!windows.has(tab.windowId)) windows.set(tab.windowId, windows.size + 1);
      const discarded = Boolean(tab.discarded || optimisticSleepUrls.has(tab.id));
      return {
        ...tab,
        windowNumber: windows.get(tab.windowId),
        host: getTabHost(tab.url),
        discarded,
        freedByTabOut: discarded && hasFreedFeedback(tab.id, now),
        isTabOut: tab.url === newtabUrl || tab.url === 'chrome://newtab/',
      };
    });
    scheduleFreedFeedbackCleanup();
    const realTabs = getRealTabs();
    domainGroups = groupTabs(realTabs);
    // Pin each domain to its first position for the lifetime of this dashboard.
    for (const { domain } of domainGroups) {
      if (!cardSlots.has(domain)) cardSlots.set(domain, cardSlots.size);
    }
    return previous.length !== openTabs.length || openTabs.some((tab, i) =>
      tab.id !== previous[i].id || tab.url !== previous[i].url || tab.title !== previous[i].title ||
      tab.index !== previous[i].index || tab.windowNumber !== previous[i].windowNumber);
  }

  /**
   * getRealTabs()
   *
   * Returns tabs that are real web pages — no chrome://, extension
   * pages, about:blank, etc.
   */
  function getRealTabs() {
    return openTabs.filter(tab => tab.host);
  }

  function getDuplicateTabGroups(tabs) {
    const tabsByUrl = new Map();
    for (const tab of tabs || []) {
      if (!tab.url) continue;
      const matching = tabsByUrl.get(tab.url) || [];
      matching.push(tab);
      tabsByUrl.set(tab.url, matching);
    }

    return [...tabsByUrl.entries()]
      .filter(([, matching]) => matching.length > 1)
      .map(([url, matching]) => ({ url, tabs: matching }));
  }

  function tabLocation(tab) {
    const position = Number.isInteger(tab.index) ? ` · Tab ${tab.index + 1}` : '';
    return `Window ${tab.windowNumber}${position}${tab.active ? ' · Active' : ''}`;
  }

  function canFreeMemoryFromTab(tab) {
    return Boolean(
      tab &&
      tab.id != null &&
      (!tab.pendingUrl || tab.pendingUrl === tab.url) &&
      !tab.active &&
      !tab.discarded &&
      tab.autoDiscardable !== false &&
      !tab.audible &&
      !tab.pinned
    );
  }

  function getFreeMemoryCandidates(tabs) {
    return (tabs || []).filter(canFreeMemoryFromTab);
  }

  function getTabViews() {
    const open = getRealTabs();
    const duplicates = getDuplicateTabGroups(open);
    return {
      open,
      sleeping: open.filter(tab => tab.discarded),
      duplicates: duplicates.flatMap(group => group.tabs),
      extraCopies: duplicates.reduce((total, group) => total + group.tabs.length - 1, 0),
      saved: getActiveSavedTabs(),
    };
  }

  function groupTabs(realTabs) {
    // Landing pages (Gmail inbox, Twitter home, etc.) get their own special group
    // so they can be closed together without affecting content tabs on the same domain.
    const LANDING_PAGE_PATTERNS = [
      { hostname: 'mail.google.com', test: (p, h) =>
          !h.includes('#inbox/') && !h.includes('#sent/') && !h.includes('#search/') },
      { hostname: 'x.com',               pathExact: ['/home'] },
      { hostname: 'www.linkedin.com',    pathExact: ['/'] },
      { hostname: 'github.com',          pathExact: ['/'] },
      { hostname: 'www.youtube.com',     pathExact: ['/'] },
      // Merge personal patterns from config.local.js (if it exists)
      ...(typeof LOCAL_LANDING_PAGE_PATTERNS !== 'undefined' ? LOCAL_LANDING_PAGE_PATTERNS : []),
    ];

    function isLandingPage(url) {
      try {
        const parsed = new URL(url);
        return LANDING_PAGE_PATTERNS.some(p => {
          // Support both exact hostname and suffix matching (for wildcard subdomains)
          const hostnameMatch = p.hostname
            ? parsed.hostname === p.hostname
            : p.hostnameEndsWith
              ? parsed.hostname.endsWith(p.hostnameEndsWith)
              : false;
          if (!hostnameMatch) return false;
          if (p.test)       return p.test(parsed.pathname, url);
          if (p.pathPrefix) return parsed.pathname.startsWith(p.pathPrefix);
          if (p.pathExact)  return p.pathExact.includes(parsed.pathname);
          return parsed.pathname === '/';
        });
      } catch { return false; }
    }

    const groupMap    = Object.create(null);
    const landingTabs = [];

    // Custom group rules from config.local.js (if any)
    const customGroups = typeof LOCAL_CUSTOM_GROUPS !== 'undefined' ? LOCAL_CUSTOM_GROUPS : [];

    // Check if a URL matches a custom group rule; returns the rule or null
    function matchCustomGroup(url) {
      try {
        const parsed = new URL(url);
        return customGroups.find(r => {
          const hostMatch = r.hostname
            ? parsed.hostname === r.hostname
            : r.hostnameEndsWith
              ? parsed.hostname.endsWith(r.hostnameEndsWith)
              : false;
          if (!hostMatch) return false;
          if (r.pathPrefix) return parsed.pathname.startsWith(r.pathPrefix);
          return true; // hostname matched, no path filter
        }) || null;
      } catch { return null; }
    }

    for (const tab of realTabs) {
      try {
        if (isLandingPage(tab.url)) {
          landingTabs.push(tab);
          continue;
        }

        // Check custom group rules first (e.g. merge subdomains, split by path)
        const customRule = matchCustomGroup(tab.url);
        if (customRule) {
          const key = customRule.groupKey;
          if (!groupMap[key]) groupMap[key] = { domain: key, label: customRule.groupLabel, tabs: [] };
          groupMap[key].tabs.push(tab);
          continue;
        }

        const hostname = tab.host;
        if (!groupMap[hostname]) groupMap[hostname] = { domain: hostname, tabs: [] };
        groupMap[hostname].tabs.push(tab);
      } catch {
        // Skip malformed URLs
      }
    }

    if (landingTabs.length > 0) {
      groupMap['__landing-pages__'] = { domain: '__landing-pages__', tabs: landingTabs };
    }

    // Sort: landing pages first, then domains from landing page sites, then by tab count
    // Collect exact hostnames and suffix patterns for priority sorting
    const landingHostnames = new Set(LANDING_PAGE_PATTERNS.map(p => p.hostname).filter(Boolean));
    const landingSuffixes = LANDING_PAGE_PATTERNS.map(p => p.hostnameEndsWith).filter(Boolean);
    function isLandingDomain(domain) {
      if (landingHostnames.has(domain)) return true;
      return landingSuffixes.some(s => domain.endsWith(s));
    }
    return Object.values(groupMap).sort((a, b) => {
      const aIsLanding = a.domain === '__landing-pages__';
      const bIsLanding = b.domain === '__landing-pages__';
      if (aIsLanding !== bIsLanding) return aIsLanding ? -1 : 1;

      const aIsPriority = isLandingDomain(a.domain);
      const bIsPriority = isLandingDomain(b.domain);
      if (aIsPriority !== bIsPriority) return aIsPriority ? -1 : 1;

      return b.tabs.length - a.tabs.length;
    });
  }

  async function focusTabById(tabId) {
    const tab = await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  }

  /**
   * focusTab(url)
   *
   * Switches Chrome to the tab with the given URL (exact match first,
   * then hostname fallback). Also brings the window to the front.
   */
  async function focusTab(url) {
    if (!url) return;
    const allTabs = await chrome.tabs.query({});
    const currentWindow = await chrome.windows.getCurrent();

    // Try exact URL match first
    let matches = allTabs.filter(t => t.url === url);

    // Fall back to hostname match
    if (matches.length === 0) {
      try {
        const targetHost = new URL(url).hostname;
        matches = allTabs.filter(t => {
          try { return new URL(t.url).hostname === targetHost; }
          catch { return false; }
        });
      } catch {}
    }

    if (matches.length === 0) return;

    // Prefer a match in a different window so it actually switches windows
    const match = matches.find(t => t.windowId !== currentWindow.id) || matches[0];
    await focusTabById(match.id);
  }

  function matchesCurrentUrl(tab, url) {
    return tab?.url === url && (!tab.pendingUrl || tab.pendingUrl === url);
  }

  async function getLiveTab(tabId, url) {
    if (!Number.isInteger(tabId) || tabId < 0 || !url) return null;
    try {
      const tab = await chrome.tabs.get(tabId);
      // A navigation in progress can still report the old committed URL.
      return matchesCurrentUrl(tab, url) ? tab : null;
    } catch {
      return null;
    }
  }

  async function discardTabsInBackground(candidates) {
    let changed = false;
    let slept = 0;
    for (const { id, url } of candidates) {
      // A later item in the queue may have changed while Chrome discarded earlier tabs.
      const live = await getLiveTab(id, url);
      if (!canFreeMemoryFromTab(live) || optimisticSleepUrls.get(id) !== url) {
        if (optimisticSleepUrls.get(id) === url) {
          optimisticSleepUrls.delete(id);
          freedFeedbackUntilByTabId.delete(id);
        }
        changed = true;
        continue;
      }
      try {
        const sleeping = await chrome.tabs.discard(id);
        // Chrome can replace the tab during discard. Follow only the exact
        // replacement it returned, never another open copy of the same URL.
        if (sleeping?.id != null && sleeping.id !== id) {
          changed = true;
          if (!sleeping.discarded || !matchesCurrentUrl(sleeping, url)) continue;
          const until = freedFeedbackUntilByTabId.get(id);
          if (until) freedFeedbackUntilByTabId.set(sleeping.id, until);
          const candidate = findReviewTab(id);
          if (candidate?.url === url) candidate.id = sleeping.id;
        }
        if (sleeping?.discarded) slept++;
      } catch (err) {
        console.warn('[tab-out] Could not discard tab:', id, err);
      }
    }
    if (changed) {
      await fetchOpenTabs();
      renderOpenTabsView();
    }
    return slept;
  }

  function sleepTabsOptimistically(tabs) {
    const candidates = getFreeMemoryCandidates(tabs);
    const feedbackUntil = Date.now() + FREED_FEEDBACK_MS;

    for (const tab of candidates) {
      optimisticSleepUrls.set(tab.id, tab.url);
      freedFeedbackUntilByTabId.set(tab.id, feedbackUntil);
      tab.discarded = true;
      tab.freedByTabOut = true;
    }

    scheduleFreedFeedbackCleanup();
    return {
      count: candidates.length,
      completed: discardTabsInBackground(candidates),
    };
  }

  return {
    fetchOpenTabs, getRealTabs, getDuplicateTabGroups, tabLocation, canFreeMemoryFromTab,
    getFreeMemoryCandidates, getTabViews, groupTabs, focusTabById, focusTab, matchesCurrentUrl,
    getLiveTab, sleepTabsOptimistically
  };
})();
