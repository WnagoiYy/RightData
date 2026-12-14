import { beginStartup } from './lib/startup';

// Begin native work before downloading/evaluating React and the component library.
void beginStartup().then(({ user }) => {
  // Fetch the login form alongside the shell only when there is no session.
  if (!user) return import('./components/Login');
}).catch(() => {}); // Application presents restore errors once mounted.
void import('./assets/fonts/fonts.css').catch(() => {}); // Keep the system-font fallback usable.
void import('./main').catch(() => {
  window.dispatchEvent(new Event('rightdata:startup-error'));
});
