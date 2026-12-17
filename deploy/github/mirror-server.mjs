import { createHash, createPublicKey, randomUUID, timingSafeEqual, verify } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, readlink, rename, rm, stat, symlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { mirrorFiles } from './mirror-files.mjs';

const root = process.env.RIGHTDATA_MIRROR_ROOT;
const publicUrl = process.env.RIGHTDATA_MIRROR_URL;
const token = (await readFile(process.env.RIGHTDATA_MIRROR_TOKEN_FILE, 'utf8')).trim();
const keyBytes = Buffer.from((await readFile(process.env.RIGHTDATA_MIRROR_KEY_FILE, 'utf8')).trim(), 'base64');
if (!root || new URL(publicUrl).protocol !== 'https:' || !/^[a-f0-9]{64}$/.test(token) ||
    keyBytes.length !== 42 || keyBytes.subarray(0, 2).toString() !== 'Ed') {
  throw new Error('Invalid mirror configuration');
}
const publicKey = createPublicKey({
  key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), keyBytes.subarray(10)]),
  format: 'der', type: 'spki',
});
const auth = Buffer.from(`Bearer ${token}`);
const releases = join(root, 'releases');
const incoming = join(root, '.incoming');
await mkdir(releases, { recursive: true });
await mkdir(incoming, { recursive: true, mode: 0o700 });

function reply(response, status, code) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify({ code }));
}

function compareVersion(left, right) {
  const parts = right.split('.');
  for (const [index, part] of left.split('.').entries()) {
    const difference = Number(part) - Number(parts[index]);
    if (difference) return difference;
  }
  return 0;
}

async function verifyFiles(directory, version, files) {
  for (const { platform, arch, packageName, manifestName } of files) {
    const path = join(directory, packageName);
    const manifest = JSON.parse(await readFile(join(directory, manifestName), 'utf8'));
    const signatureText = (await readFile(`${path}.minisig`, 'utf8')).trim();
    const [comment, encoded, trustedComment, global] = signatureText.split(/\r?\n/);
    const signature = Buffer.from(encoded || '', 'base64');
    const payload = signature.subarray(10);
    if (manifest.version !== version || manifest.platform !== platform || manifest.arch !== arch ||
        manifest.fileName !== packageName || manifest.size !== (await stat(path)).size ||
        manifest.downloadUrl !== `${publicUrl}/releases/v${version}/${packageName}` ||
        signatureText !== manifest.signature?.trim() || signatureText.split(/\r?\n/).length !== 4 ||
        !comment?.startsWith('untrusted comment: ') || !trustedComment?.startsWith('trusted comment: ') ||
        signature.length !== 74 || signature.subarray(0, 2).toString() !== 'ED' ||
        !signature.subarray(2, 10).equals(keyBytes.subarray(2, 10)) ||
        !verify(null, Buffer.concat([payload, Buffer.from(trustedComment.slice(17))]), publicKey, Buffer.from(global || '', 'base64'))) {
      throw new Error(`Invalid manifest or signature: ${manifestName}`);
    }
    const sha = createHash('sha256');
    const prehash = createHash('blake2b512');
    for await (const chunk of createReadStream(path)) {
      sha.update(chunk);
      prehash.update(chunk);
    }
    if (manifest.sha256 !== sha.digest('hex') || !verify(null, prehash.digest(), publicKey, payload)) {
      throw new Error(`Invalid package: ${packageName}`);
    }
  }
}

async function pruneReleases(version) {
  const older = (await readdir(releases, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && /^v\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(entry.name))
    .map(entry => entry.name.slice(1))
    .filter(candidate => compareVersion(candidate, version) < 0)
    .sort((a, b) => compareVersion(b, a));
  for (const candidate of older.slice(1)) {
    const active = await readlink(join(root, 'current'));
    if (active.replaceAll('\\', '/') !== `releases/v${version}`) return;
    await rm(join(releases, `v${candidate}`), { recursive: true });
  }
}

async function activate(version, files, staging, release) {
  const current = join(root, 'current');
  const active = await readlink(current).catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const previous = /^releases\/v(\d{1,6}\.\d{1,6}\.\d{1,6})$/.exec(active.replaceAll('\\', '/'))?.[1];
  if ((active && !previous) || (previous && compareVersion(version, previous) < 0)) {
    return false;
  }
  const published = await stat(release).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  await verifyFiles(published ? release : staging, version, files);
  if (published && previous === version) return true;
  if (!published) await rename(staging, release);
  const next = join(root, `.current-${randomUUID()}`);
  try {
    await symlink(`releases/v${version}`, next);
    await rename(next, current);
  } finally {
    await rm(next, { force: true });
  }
  return true;
}

let activating = false;
const service = createServer({ requestTimeout: 900_000 }, async (request, response) => {
  if (request.method === 'GET' && request.url === '/rightdata-upload/healthz') {
    return reply(response, 200, 'rightdata-mirror');
  }
  const credential = Buffer.from(request.headers.authorization || '');
  if (credential.length !== auth.length || !timingSafeEqual(credential, auth)) {
    return reply(response, 401, 'unauthorized');
  }
  const match = /^\/rightdata-upload\/v(\d{1,6}\.\d{1,6}\.\d{1,6})\/([A-Za-z0-9._-]+)$/.exec(request.url);
  if (!match) return reply(response, 404, 'not_found');
  const [, version, name] = match;
  const files = mirrorFiles(version);
  const staging = join(incoming, `v${version}`);
  const release = join(releases, `v${version}`);
  if (request.method === 'POST' && name === 'activate') {
    if (activating) return reply(response, 409, 'activation_in_progress');
    activating = true;
    try {
      if (!await activate(version, files, staging, release)) return reply(response, 409, 'version_conflict');
      // The release is already live. Retry cleanup on the next successful activation.
      await pruneReleases(version).catch(error => console.error('Mirror cleanup failed:', error.message));
      return reply(response, 200, 'active');
    } catch (error) {
      console.error(`v${version} activation failed: ${error.message}`);
      return reply(response, 422, 'invalid_release');
    } finally {
      activating = false;
    }
  }
  const packageFile = files.some(file => file.packageName === name);
  const metadata = files.some(file => file.manifestName === name || `${file.packageName}.minisig` === name);
  if (request.method !== 'PUT' || (!packageFile && !metadata)) return reply(response, 404, 'not_found');
  const size = Number(request.headers['content-length']);
  if (!Number.isSafeInteger(size) || size < 1 || size > (packageFile ? 256 * 1024 * 1024 : 64 * 1024)) {
    return reply(response, 413, 'invalid_size');
  }
  const temporary = join(staging, `.${randomUUID()}`);
  try {
    if (await stat(release).then(() => true, error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    })) {
      request.resume();
      return reply(response, 200, 'published');
    }
    await mkdir(staging, { recursive: true });
    await pipeline(request, createWriteStream(temporary, { flags: 'wx', mode: 0o644 }));
    await rename(temporary, join(staging, name));
    return reply(response, 200, 'stored');
  } catch (error) {
    console.error(`v${version} ${name}: ${error.message}`);
    if (!response.destroyed) return reply(response, 500, 'upload_failed');
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
});
service.listen(Number(process.env.RIGHTDATA_MIRROR_PORT || 18091), process.env.RIGHTDATA_MIRROR_BIND || '127.0.0.1');
