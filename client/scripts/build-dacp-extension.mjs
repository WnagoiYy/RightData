import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../extensions/dacp-workbench/', import.meta.url));
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run this build through npm run build:dacp-extension.');
const run = args => {
  const result = spawnSync(process.execPath, [npm, ...args], { cwd, stdio: 'inherit', windowsHide: true });
  if (result.error || result.status !== 0) process.exit(result.status || 1);
};
if (!existsSync(new URL('../extensions/dacp-workbench/node_modules/wxt/package.json', import.meta.url))) run(['ci']);
run(['run', 'build']);
