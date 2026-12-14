import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const runtime = fileURLToPath(new URL('../runtime/', import.meta.url));
const read = async name => JSON.parse((await readFile(join(runtime, name), 'utf8')).replace(/^\uFEFF/, ''));

const sync = process.argv.includes('--sync');
export const desktop = await read(sync ? 'workflow-perf-after.json' : 'agent-native-session.json');
export const backend = await read(sync ? 'workflow-perf-session.json' : 'agent-integration-session.json');
if (sync) {
  assert.equal(desktop.port, 9255);
  assert.equal(backend.address, 'http://127.0.0.1:18679');
  assert.equal(backend.username, 'client-test');
}
assert.equal(dirname(resolve(desktop.runtime)), resolve(runtime));
assert.match(basename(desktop.runtime), /^client-native-[0-9a-f]+$/);
assert.ok(Number.isInteger(desktop.port) && desktop.port > 0 && desktop.port <= 65535);
assert.match(backend.address, /^http:\/\/127\.0\.0\.1:\d+$/);

// The isolated launcher configures its own network service. Never rebind a
// running desktop or seed fixtures until the actual connection is verified.
export async function verifyBackend(invoke) {
  const { settings } = await invoke('transport_get_state');
  assert.equal(settings.serverUrl.replace(/\/$/, ''), backend.address);
  assert.equal(settings.allowPublicRelay, false);
}
