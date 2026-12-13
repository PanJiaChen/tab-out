'use strict';

// One preview for dashboard rows, review candidates and saved links.
const syncTabPreview = (() => {
  const preview = document.getElementById('tabPreview');
  const title = preview.querySelector('strong');
  const address = preview.querySelector('span');
  const selector = '.chip-target, .review-tab-title, .deferred-title, .archive-item-title';
  let owner = null;
  let timer;

  function hide() {
    if (!owner) return;
    clearTimeout(timer);
    owner.removeAttribute('aria-describedby');
    owner = null;
    preview.hidden = true;
    title.textContent = '';
    address.textContent = '';
  }

  function position() {
    const rect = owner.getBoundingClientRect();
    const gap = 7;
    const margin = 12;
    // The root clientWidth can include the reserved scrollbar gutter.
    const width = document.body.clientWidth;
    const height = preview.offsetHeight;
    const below = rect.bottom + gap;
    const above = rect.top - height - gap;
    const top = below + height <= innerHeight - margin ? below : above;
    preview.style.left = Math.max(margin, Math.min(rect.left, width - preview.offsetWidth - margin)) + 'px';
    preview.style.top = Math.max(margin, top) + 'px';
  }

  function previewAddress(url) {
    try {
      const parsed = new URL(url);
      parsed.username = '';
      parsed.password = '';
      parsed.search = '';
      parsed.hash = '';
      return parsed.href;
    } catch {
      return '';
    }
  }

  function show() {
    if (!owner.isConnected || document.hidden) return hide();
    const row = owner.closest('.page-chip');
    const url = row?.dataset.tabUrl || owner.dataset.previewUrl || owner.getAttribute('href');
    const label = owner.dataset.previewTitle ?? owner.textContent.trim();
    const path = previewAddress(url);
    title.textContent = label && label !== url ? label : path;
    address.textContent = title.textContent !== path ? path : '';
    owner.setAttribute('aria-describedby', preview.id);
    preview.hidden = false;
    position();
  }

  function enter(event) {
    if (!(event.target instanceof Element) || event.pointerType === 'touch' || event.target.closest('.chip-state-stack')) return;
    const target = event.target.closest(selector);
    if (!target || target === owner) return;
    hide();
    owner = target;
    timer = setTimeout(show, event.type === 'focusin' ? 150 : 420);
  }

  function leave(event) {
    if (!owner?.contains(event.target)) return;
    if (event.relatedTarget instanceof Element && owner.contains(event.relatedTarget) &&
        !event.relatedTarget.closest('.chip-state-stack')) return;
    hide();
  }

  document.addEventListener('pointerover', enter);
  document.addEventListener('pointerout', leave);
  document.addEventListener('focusin', enter);
  document.addEventListener('focusout', leave);
  document.addEventListener('pointerdown', hide);
  document.addEventListener('keydown', hide);
  document.addEventListener('input', hide);
  document.addEventListener('visibilitychange', hide);
  window.addEventListener('resize', hide);
  window.addEventListener('scroll', hide, true);
  return () => {
    if (!owner) return;
    if (!owner.isConnected) hide();
    else if (!preview.hidden) position();
  };
})();
