import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { mirrorFiles } from './mirror-files.mjs';

const { version } = JSON.parse(await readFile('client/package.json', 'utf8'));
if (!/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version)) throw new Error('Invalid release version');
const origin = 'https://39.106.128.14';
const directory = 'test/artifacts/release';
const token = process.env.RIGHTDATA_MIRROR_UPLOAD_TOKEN?.trim();
if (!/^[a-f0-9]{64}$/.test(token || '')) throw new Error('The mirror upload credential is missing');
const headers = { Authorization: `Bearer ${token}` };
const base = `${origin}/rightdata-upload/v${version}`;
const publicBase = `${origin}/rightdata-updates`;

async function upload(name, options) {
  const url = `${base}/${name}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    let response;
    try {
      response = await fetch(url, { ...options(), redirect: 'error', signal: AbortSignal.timeout(12 * 60_000) });
    } catch (error) {
      if (attempt === 2) throw error;
    }
    if (response?.ok) {
      await response.body?.cancel();
      return;
    }
    const status = response?.status;
    await response?.body?.cancel();
    if (attempt === 2 || (status && status < 500 && status !== 429)) {
      throw new Error(`Mirror ${name}: HTTP ${status}`);
    }
    await delay(2000 * (attempt + 1));
  }
}

const manifests = [];
for (const { packageName, manifestName } of mirrorFiles(version)) {
  const packagePath = join(directory, packageName);
  const signaturePath = `${packagePath}.minisig`;
  const manifest = JSON.parse(await readFile(join(directory, manifestName), 'utf8'));
  const packageSize = (await stat(packagePath)).size;
  const signatureSize = (await stat(signaturePath)).size;
  if (manifest.version !== version || manifest.fileName !== packageName || manifest.size !== packageSize) {
    throw new Error(`Build artifacts differ from ${manifestName}`);
  }
  const downloadUrl = `${publicBase}/releases/v${version}/${packageName}`;
  const body = Buffer.from(JSON.stringify({ ...manifest, downloadUrl }));
  for (const [name, path, size] of [[packageName, packagePath, packageSize], [`${packageName}.minisig`, signaturePath, signatureSize]]) {
    await upload(name, () => ({
      method: 'PUT', headers: { ...headers, 'Content-Length': String(size) },
      body: createReadStream(path), duplex: 'half',
    }));
  }
  await upload(manifestName, () => ({ method: 'PUT', headers, body }));
  manifests.push({ ...manifest, manifestName, downloadUrl });
  console.log(`Uploaded ${packageName} and its signed metadata`);
}
await upload('activate', () => ({ method: 'POST', headers }));

for (const expected of manifests) {
  const verifyOptions = { redirect: 'error', signal: AbortSignal.timeout(30_000) };
  const manifest = await fetch(`${publicBase}/current/${expected.manifestName}`, verifyOptions);
  const current = manifest.ok && await manifest.json();
  const asset = await fetch(expected.downloadUrl, { ...verifyOptions, method: 'HEAD' });
  if (!current || current.version !== version || current.sha256 !== expected.sha256 ||
      current.signature !== expected.signature || current.downloadUrl !== expected.downloadUrl ||
      !asset.ok || Number(asset.headers.get('content-length')) !== expected.size) {
    throw new Error(`Public mirror check failed for ${expected.manifestName}`);
  }
}
console.log(`Verified all ${manifests.length} GitHub Actions packages at ${publicBase}/releases/v${version}/`);
