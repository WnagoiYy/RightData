(() => {
  if (location.origin !== 'http://135.10.141.31:9000' || !location.pathname.startsWith('/dacp/')) return;
  const shell = window === window.top;
  const query = '/dacp/dataquery/data_query';
  if (!shell && location.pathname !== query) return;

  // Keep the retry guard across redirects, including the 404 page's countdown.
  const key = shell ? 'rightdata:frame-retry' : 'rightdata:query-retry';
  let recovering = false;
  function check() {
    if (recovering || !document.body) return;
    if (document.querySelector('textarea, .CodeMirror, .monaco-editor, .ace_editor')) return;
    const text = document.body.innerText.replace(/\s+/g, '');
    if (text.length > 500 || !text.startsWith('404') || !text.includes('您访问的页面不存在')) return;
    try {
      const last = Number(sessionStorage.getItem(key));
      if (last && Date.now() - last < 60000) return;
      sessionStorage.setItem(key, String(Date.now()));
    } catch {
      return;
    }
    recovering = true;
    location.replace(shell ? '/dacp/console/frame?menuActive=sql-query' : query);
  }

  window.addEventListener('rightdata:dacp-resume', check);
  window.addEventListener('pageshow', check);
  document.addEventListener('DOMContentLoaded', () => {
    check();
    // The error template may render asynchronously after the document loads.
    for (const delay of [250, 900, 1800]) setTimeout(check, delay);
  }, { once: true });
})();
