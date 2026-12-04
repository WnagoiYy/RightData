export const mirrorTargets = [
  'windows-x64', 'macos-x64', 'macos-arm64', 'auto-macos-x64', 'auto-macos-arm64',
  'server-windows-x64', 'server-linux-x64', 'server-linux-arm64',
];

export function mirrorFiles(version) {
  return mirrorTargets.map(target => {
    const [platform, arch] = target.replace(/^(auto|server)-/, '').split('-');
    const server = target.startsWith('server-');
    const extension = server ? (platform === 'windows' ? 'zip' : 'tar.gz')
      : target.startsWith('auto-') ? 'app.tar.gz' : platform === 'windows' ? 'exe' : 'dmg';
    const packageName = `RightData${server ? 'Server' : ''}-${version}-${platform}-${arch}.${extension}`;
    return { target, platform, arch, packageName, manifestName: `latest-${target}.json` };
  });
}
