(() => {
  if (location.origin !== 'http://135.10.141.31:9000' || !location.pathname.startsWith('/dacp/')) return;
  let expired = false;
  function expire() {
    if (expired) return;
    expired = true;
    // The native navigation guard cancels this before the login page loads.
    window.top.location.replace('/dacp/login');
  }
  if (window !== window.top && location.pathname.startsWith('/dacp/login')) {
    expire();
    return;
  }
  const sessionMessage = /(?:登录|登陆|会话|session|cookie).{0,12}(?:失效|过期|超时|expired|timeout)|(?:请|需要)重新登[录陆]|未登[录陆]|尚未登[录陆]/i;
  for (const name of ['alert', 'confirm']) {
    const original = window[name];
    window[name] = function (message) {
      if (expired || sessionMessage.test(String(message))) {
        expire();
        return name === 'confirm' ? false : undefined;
      }
      return original.apply(window, arguments);
    };
  }
})();
