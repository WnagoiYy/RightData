(() => {
  const defaultTarget = () => document.querySelector('base[target]')?.target || '_self';
  const samePage = target => {
    const name = String(target).toLowerCase();
    return name === '_blank' || (name && !['_self', '_parent', '_top'].includes(name) && !window.frames[target]);
  };

  document.addEventListener('click', event => {
    const link = event.composedPath().find(element => element instanceof HTMLAnchorElement && element.hasAttribute('href'));
    if (link && samePage(link.target || defaultTarget())) link.target = '_self';
  }, true);

  document.addEventListener('submit', event => {
    const { target: form, submitter } = event;
    if (submitter?.hasAttribute('formtarget')) {
      if (samePage(submitter.formTarget)) submitter.formTarget = '_self';
    } else if (form instanceof HTMLFormElement && samePage(form.target || defaultTarget())) {
      form.target = '_self';
    }
  }, true);

  const open = window.open.bind(window);
  window.open = (url, target = '_blank', features) => {
    if (url && samePage(target || '_blank')) {
      const destination = new URL(url, document.baseURI);
      if (destination.protocol === 'http:' || destination.protocol === 'https:') {
        window.location.assign(destination.href);
        return null;
      }
    }
    return open(url, target, features);
  };

  if (window !== window.top || !['http:', 'https:'].includes(location.protocol)) return;
  const mountBack = () => {
    const host = document.createElement('div');
    host.style.cssText = 'all:initial!important;position:fixed!important;top:12px!important;left:12px!important;z-index:2147483647!important';
    const root = host.attachShadow({ mode: 'open' });
    const back = document.createElement('button');
    back.type = 'button';
    back.title = '返回在线链接';
    back.setAttribute('aria-label', back.title);
    back.style.cssText = 'display:grid;place-items:center;width:34px;height:34px;padding:0;border:1px solid #d9e4f5;border-radius:50%;background:#fff;color:#234577;box-shadow:0 2px 9px #12346426;cursor:pointer';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '18');
    svg.setAttribute('height', '18');
    svg.setAttribute('viewBox', '0 0 24 24');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', 'M20 12H4m7-7-7 7 7 7');
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '2');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    svg.append(path);
    back.append(svg);
    back.addEventListener('click', event => {
      event.stopPropagation();
      location.assign('https://rightdata.invalid/online-link-back');
    });
    root.append(back);
    document.documentElement.append(host);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountBack, { once: true });
  else mountBack();
})();
