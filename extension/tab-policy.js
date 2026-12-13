'use strict';

function withDuplicateLock(action) {
  return navigator.locks ? navigator.locks.request('tab-out-dedup', action) : action();
}

function isTabOutUrl(url) {
  return url === chrome.runtime.getURL('index.html') || url === 'chrome://newtab/';
}

// Pure decisions shared by the card, Duplicates dialog, Review and live checks.
function matchesCurrentUrl(tab, url) {
  return tab != null && tab.url === url && (!tab.pendingUrl || tab.pendingUrl === url);
}

function protectedTab(tab) {
  return Boolean(tab.active || tab.pinned || tab.audible);
}

function stableTab(tab) {
  return tab?.id != null && Boolean(tab.url) && matchesCurrentUrl(tab, tab.url);
}

function canFreeMemoryFromTab(tab) {
  return stableTab(tab) && !protectedTab(tab) && !tab.discarded && tab.autoDiscardable !== false;
}

function groupTabsByUrl(tabs) {
  const byUrl = new Map();
  for (const tab of tabs) {
    if (!tab.url) continue;
    if (!byUrl.has(tab.url)) byUrl.set(tab.url, []);
    byUrl.get(tab.url).push(tab);
  }
  return byUrl;
}

// Navigating copies count in Duplicates, but cannot serve as the retained
// page. Every protected tab stays open, including actives in other windows.
function duplicatePlan(tabs, preferredId) {
  const stable = tabs.filter(stableTab);
  const keep = stable.find(tab => tab.active) || stable.find(protectedTab)
    || stable.find(tab => tab.id === preferredId)
    || stable.reduce((best, tab) => {
      if (!best || (tab.lastAccessed || 0) > (best.lastAccessed || 0)) return tab;
      return best;
    }, null);
  return { keep, extras: stable.filter(tab => tab !== keep && !protectedTab(tab)) };
}

// A fresh snapshot may reduce the scope of a click but must never expand it.
function recheckExtras(displayed, live, preferredId) {
  if (!displayed.keep) return [];
  const current = duplicatePlan(live, preferredId);
  if (current.keep?.id !== displayed.keep.id || current.keep.url !== displayed.keep.url) return [];
  const offered = new Map(displayed.extras.map(tab => [tab.id, tab.url]));
  return current.extras.filter(tab => offered.get(tab.id) === tab.url);
}

function getDuplicateTabGroups(tabs, preferences) {
  const groups = [];
  for (const [url, copies] of groupTabsByUrl(tabs)) {
    if (copies.length > 1) {
      groups.push({ url, tabs: copies, ...duplicatePlan(copies, preferences?.get(url)) });
    }
  }
  return groups;
}

function countExtraCopies(groups) {
  return groups.reduce((total, group) => total + group.extras.length, 0);
}
