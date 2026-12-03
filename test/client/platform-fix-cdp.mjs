import { chromium } from '../../client/node_modules/@playwright/test/index.mjs';

export async function connectFixNative() {
  const { webSocketDebuggerUrl } = await (await fetch('http://127.0.0.1:9227/json/version')).json();
  const socket = new WebSocket(webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  const transport = {
    send(message) {
      // WebView2 omits browserContextId for Vite's SharedWorker targets.
      // These tests drive documents, so leave shared workers outside CDP auto-attach.
      if (message.method === 'Target.setAutoAttach') message.params.filter = [{ type: 'shared_worker', exclude: true }, ...(message.params.filter ?? [{ type: 'browser', exclude: true }, { type: 'tab', exclude: true }, {}])];
      socket.send(JSON.stringify(message));
    },
    close() { socket.close(); },
  };
  socket.onmessage = event => transport.onmessage?.(JSON.parse(event.data));
  socket.onclose = () => transport.onclose?.();
  return chromium.connectOverCDP(transport);
}
