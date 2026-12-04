import { spawnSync } from 'node:child_process';
import { mkdirSync, copyFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const [target, mode] = process.argv.slice(2);
const warmCache = mode === '--warm-cache';
const targets = { 'x86_64-pc-windows-msvc': ['windows', 'x64'], 'aarch64-apple-darwin': ['macos', 'arm64'], 'x86_64-apple-darwin': ['macos', 'x64'] };
if (!targets[target]) throw new Error('Unsupported release target');
const [platform, arch] = targets[target];
const env = { ...process.env, CARGO_TARGET_DIR: join(root, 'client/target'), MACOSX_DEPLOYMENT_TARGET: '12.0' };
function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit', shell: false, windowsHide: true });
  if (result.status !== 0) throw new Error(`${command} exited ${result.status}: ${result.error || ''}`);
}
const serviceTarget = join(root, 'client/network-service/target');
run('cargo', ['build', '--locked', '--release', '--manifest-path', 'client/network-service/Cargo.toml', '--target-dir', serviceTarget, '--target', target]);
const serviceBinary = join(serviceTarget, target, 'release', `rightdata-network-service${platform === 'windows' ? '.exe' : ''}`);
if (platform === 'windows') {
  const directory = join(root, `client/target/${target}/release`);
  mkdirSync(directory, { recursive: true });
  copyFileSync(serviceBinary, join(directory, 'rightdata-network-service.exe'));
}
if (platform === 'macos') {
  const directory = join(root, 'client/target/macos-resources');
  mkdirSync(directory, { recursive: true });
  const helper = join(directory, 'rightdata-network-service');
  copyFileSync(serviceBinary, helper);
  run('/usr/bin/codesign', ['--force', '--sign', '-', helper]);
}
if (!existsSync(join(root, 'client/dist/index.html')) ||
    !existsSync(join(root, 'client/extensions/dacp-workbench/.output/edge-mv3/manifest.json'))) {
  throw new Error('The frontend job must provide the app and DACP extension assets');
}
const frontendConfig = JSON.stringify({ build: { beforeBuildCommand: null } });
const bundleArgs = warmCache ? ['--no-bundle'] : ['--bundles', platform === 'windows' ? 'nsis' : 'app,dmg'];
run(process.execPath, ['scripts/tauri.mjs', 'build', '--ci', '--target', target, '--config', frontendConfig, ...bundleArgs], join(root, 'client'));
if (warmCache) process.exit(0);
const folder = join(root, `client/target/${target}/release/bundle/${platform === 'windows' ? 'nsis' : 'dmg'}`);
const extension = platform === 'windows' ? '.exe' : '.dmg';
const packages = readdirSync(folder).filter(name => name.endsWith(extension));
if (packages.length !== 1) throw new Error(`Expected one package, found ${packages.length}`);
if (platform === 'macos') {
  const apps = join(root, `client/target/${target}/release/bundle/macos`);
  const app = readdirSync(apps).find(name => name.endsWith('.app'));
  if (!app) throw new Error('App bundle missing');
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', join(apps, app)]);
  const archive = join(apps, 'rightdata.app.tar.gz');
  run('/usr/bin/env', ['COPYFILE_DISABLE=1', '/usr/bin/tar', '-czf', archive, '-C', apps, app]);
  run(process.execPath, ['deploy/github/sign-release.mjs', archive, platform, arch, 'test/artifacts/release']);
}
run(process.execPath, ['deploy/github/sign-release.mjs', join(folder, packages[0]), platform, arch, 'test/artifacts/release']);
