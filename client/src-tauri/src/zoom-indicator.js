(() => {
  if (!document.documentElement) return;
  document.querySelector('[data-rightdata-zoom]')?.remove();
  const badge = document.createElement('div');
  badge.dataset.rightdataZoom = '';
  badge.setAttribute('role', 'status');
  badge.textContent = '__PERCENT__%';
  badge.style.cssText = 'all:initial;position:fixed;top:12px;right:16px;z-index:2147483647;pointer-events:none;padding:5px 12px;border-radius:6px;background:#172b4dde;color:white;font:500 14px/20px system-ui';
  document.documentElement.append(badge);
  setTimeout(() => badge.remove(), 950);
})();
