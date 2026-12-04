import { readFile, readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
const version = JSON.parse(await readFile('client/package.json')).version;
const tag = `v${version}`;
const repository = process.env.GITHUB_REPOSITORY || 'WnagoiYy/RightData';
const buildSha = process.env.RIGHTDATA_BUILD_SHA || process.env.GITHUB_SHA;
const tagCommit = spawnSync('gh', ['api', `repos/${repository}/commits/${tag}`, '--jq', '.sha'], { encoding: 'utf8' });
if (tagCommit.status !== 0 || tagCommit.stdout.trim() !== buildSha) throw new Error('Create the version tag at the verified build commit before publishing');
if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME !== tag) throw new Error('Tag and package version differ');
const directory = 'test/artifacts/release';
const files = await readdir(directory);
for (const target of ['windows-x64', 'linux-x64', 'linux-arm64']) {
  const [platform, arch] = target.split('-');
  const name = `RightDataServer-${version}-${target}.${platform === 'windows' ? 'zip' : 'tar.gz'}`;
  const server = JSON.parse(await readFile(`${directory}/latest-server-${target}.json`));
  if (server.version !== version || server.platform !== platform || server.arch !== arch || server.fileName !== name || !files.includes(name) || !files.includes(`${name}.minisig`)) throw new Error(`Incomplete ${target} server package`);
}
for (const target of ['windows-x64', 'macos-arm64', 'macos-x64', 'auto-macos-arm64', 'auto-macos-x64']) {
  const manifest = JSON.parse(await readFile(`${directory}/latest-${target}.json`));
  const [platform, arch] = target.replace(/^auto-/, '').split('-');
  const ext = target.startsWith('auto-') ? 'app.tar.gz' : platform === 'macos' ? 'dmg' : 'exe';
  const name = `RightData-${version}-${platform}-${arch}.${ext}`;
  if (manifest.version !== version || manifest.platform !== platform || manifest.arch !== arch || manifest.fileName !== name || !files.includes(name) || !files.includes(`${name}.minisig`)) throw new Error(`Incomplete ${target}`);
}
// The existing tag already pins the source commit. Sending an older target_commitish
// additionally requires workflow-write permission that GITHUB_TOKEN cannot obtain.
const result = spawnSync('gh', ['release', 'create', tag, ...files.map(file => `${directory}/${file}`), '--verify-tag',
  '--title', `RightData ${version}`, '--notes-file', 'deploy/github/release-notes.md'], { stdio: 'inherit' });
if (result.status !== 0) throw new Error('Release publication failed; existing releases are never overwritten');
