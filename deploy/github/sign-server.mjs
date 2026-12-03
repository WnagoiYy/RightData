import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { signPackage } from './sign-release.mjs';
const input = process.argv[2];
const platform = process.argv[3] || 'windows';
const arch = process.argv[4] || 'x64';
const target = `${platform}-${arch}`;
if (!['windows-x64', 'linux-x64', 'linux-arm64'].includes(target)) throw new Error('Unsupported server target');
const version = JSON.parse(await readFile(new URL('../../client/package.json', import.meta.url))).version;
const fileName = `RightDataServer-${version}-${target}.${platform === 'windows' ? 'zip' : 'tar.gz'}`;
if (basename(input) !== fileName) throw new Error('Unexpected server package name');
const signed = signPackage(await readFile(input), fileName, version, JSON.parse(process.env.RIGHTDATA_UPDATE_SIGNING_KEY));
if (signed.trustedKey !== (await readFile(new URL('../../client/update-public-key.pub', import.meta.url), 'utf8')).trim()) throw new Error('Signing key mismatch');
delete signed.trustedKey;
const manifest = { version, fileName, platform, arch, ...signed,
  downloadUrl: `https://github.com/${process.env.GITHUB_REPOSITORY || 'WnagoiYy/RightData'}/releases/download/v${version}/${fileName}` };
await writeFile(join(dirname(input), `latest-server-${target}.json`), JSON.stringify(manifest, null, 2));
await writeFile(`${input}.minisig`, signed.signature);
console.log(JSON.stringify({ fileName, size: signed.size, sha256: signed.sha256 }));
