import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { mirrorFiles } from '../../deploy/github/mirror-files.mjs';

test('HTTPS mirror backend authorizes writes, verifies every asset and activates atomically', async () => {
  const fixtures = fileURLToPath(new URL('../runtime/', import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(join(fixtures, 'mirror-http-'));
  const token = randomBytes(32).toString('hex');
  const keyId = randomBytes(8);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const trusted = Buffer.concat([Buffer.from('Ed'), keyId, publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)]);
  const version = '0.1.11';
  const mirrorUrl = 'https://mirror.example.test/rightdata-updates';
  const tokenPath = join(root, 'upload.token');
  const keyPath = join(root, 'public-key');
  await writeFile(tokenPath, token);
  await writeFile(keyPath, trusted.toString('base64'));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../../deploy/github/mirror-server.mjs', import.meta.url))], {
    env: { ...process.env, RIGHTDATA_MIRROR_ROOT: root, RIGHTDATA_MIRROR_URL: mirrorUrl, RIGHTDATA_MIRROR_TOKEN_FILE: tokenPath,
      RIGHTDATA_MIRROR_KEY_FILE: keyPath, RIGHTDATA_MIRROR_PORT: '18094' },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  const closed = once(child, 'exit');
  const base = 'http://127.0.0.1:18094/rightdata-upload';
  const headers = { Authorization: `Bearer ${token}` };
  const put = (name, body, credential = headers) => fetch(`${base}/v${version}/${name}`, { method: 'PUT', headers: credential, body });
  const activate = ref => fetch(`${base}/v${ref}/activate`, { method: 'POST', headers });
  try {
    for (let attempt = 0; attempt < 50; attempt++) {
      const ready = await fetch(`${base}/healthz`).catch(() => null);
      if (ready?.ok) break;
      await delay(50);
    }
    const files = mirrorFiles(version);
    const releases = join(root, 'releases');
    const prior = ['archive', 'v0.1.10', 'v0.1.12', 'v0.1.9'];
    for (const name of prior) await mkdir(join(releases, name));
    assert.equal((await put(files[0].packageName, 'ignored', {})).status, 401);
    assert.equal((await put('unlisted.exe', 'ignored')).status, 404);
    assert.equal((await activate(version)).status, 422);
    assert.deepEqual((await readdir(releases)).sort(), prior);
    await assert.rejects(readlink(join(root, 'current')), { code: 'ENOENT' });

    for (const file of files) {
      const body = Buffer.from(file.packageName);
      const prehash = createHash('blake2b512').update(body).digest();
      const packageSignature = sign(null, prehash, privateKey);
      const note = 'timestamp:1\tfile:' + file.packageName;
      const signature = [
        'untrusted comment: test signature',
        Buffer.concat([Buffer.from('ED'), keyId, packageSignature]).toString('base64'),
        'trusted comment: ' + note,
        sign(null, Buffer.concat([packageSignature, Buffer.from(note)]), privateKey).toString('base64'),
      ].join('\n');
      const manifest = { version, platform: file.platform, arch: file.arch, fileName: file.packageName,
        size: body.length, downloadUrl: `${mirrorUrl}/releases/v${version}/${file.packageName}`,
        signature, sha256: createHash('sha256').update(body).digest('hex') };
      const corrupt = file === files[0] ? Buffer.alloc(body.length, 7) : body;
      assert.equal((await put(file.packageName, corrupt)).status, 200);
      assert.equal((await put(`${file.packageName}.minisig`, signature)).status, 200);
      assert.equal((await put(file.manifestName, JSON.stringify(manifest))).status, 200);
    }

    assert.equal((await activate(version)).status, 422);
    await assert.rejects(readlink(join(root, 'current')), { code: 'ENOENT' });
    assert.equal((await put(files[0].packageName, files[0].packageName)).status, 200);
    assert.equal((await activate(version)).status, 200);
    assert.deepEqual((await readdir(releases)).sort(), ['archive', 'v0.1.10', 'v0.1.11', 'v0.1.12']);
    assert.equal((await readlink(join(root, 'current'))).replaceAll('\\', '/'), `releases/v${version}`);
    assert.equal((await put(files[0].packageName, 'replacement')).status, 200);
    assert.equal((await activate(version)).status, 200);
    assert.equal((await activate('0.1.10')).status, 409);
    assert.equal((await readlink(join(root, 'current'))).replaceAll('\\', '/'), `releases/v${version}`);
  } finally {
    child.kill();
    await closed;
    const resolved = await realpath(root);
    assert.equal(dirname(resolved), await realpath(fixtures));
    await rm(resolved, { recursive: true, force: true });
  }
});
