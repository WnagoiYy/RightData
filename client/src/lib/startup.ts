import { isTauri } from '@tauri-apps/api/core';
import { native, type TransportState, type User } from './api';

type WarmResult = { state: TransportState; error?: undefined } | { state?: undefined; error: unknown };
type StartupResult = { state?: TransportState; user?: User; warmConnection?: Promise<WarmResult> };
let startup: Promise<StartupResult> | undefined;

// Shared by the lightweight entry and React, including StrictMode remounts.
export function beginStartup(): Promise<StartupResult> {
  return startup ??= (async () => {
    if (!isTauri()) return {};
    const initial = await native<TransportState>('transport_get_state');
    if (new URLSearchParams(window.location.search).has('preview')) return { state: initial, user: initial.session.user };
    if (!initial.session.authenticated) {
      const warmConnection = native('transport_probe')
        .then(() => native<TransportState>('transport_get_state'))
        .then(state => ({ state }), error => ({ error }));
      return { state: initial, warmConnection };
    }
    const session = await native<{ authenticated: boolean; user?: User }>('auth_restore');
    return { state: await native<TransportState>('transport_get_state'), user: session.authenticated ? session.user : undefined };
  })();
}
