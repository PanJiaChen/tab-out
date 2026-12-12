'use strict';

// Shared by the dashboard and the toolbar badge. Each copy counts once.
function getTabHost(url) {
  try {
    const { protocol, hostname } = new URL(url);
    if (protocol === 'file:') return 'local-files';
    if (['chrome:', 'chrome-extension:', 'chrome-untrusted:', 'chrome-search:', 'about:', 'edge:', 'brave:'].includes(protocol)) {
      return '';
    }
    return hostname;
  } catch {
    return '';
  }
}
