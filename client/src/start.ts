import { beginStartup } from './lib/startup';

// Begin native work before downloading/evaluating React and the component library.
void beginStartup().catch(() => {}); // Application presents restore errors once mounted.
void import('./assets/fonts/fonts.css').catch(() => {}); // Keep the system-font fallback usable.
void import('./main').catch(() => {
  window.dispatchEvent(new Event('rightdata:startup-error'));
});
