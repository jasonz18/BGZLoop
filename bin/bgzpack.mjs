#!/usr/bin/env node
// bgzpack 跨平台启动器：按当前平台选择随 npm 包分发的 Go 预编译二进制。
// 安装后可用 npx bgzpack / node_modules/.bin/bgzpack 直接调用，无需 Python 或 Go 环境。
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const GOARCH = { x64: 'amd64', arm64: 'arm64', ia32: '386' };
const key = `${process.platform}_${GOARCH[process.arch] || process.arch}`;
const exe = process.platform === 'win32' ? 'bgzpack.exe' : 'bgzpack';
const bin = path.join(here, key, exe);

if (!existsSync(bin)) {
  console.error(`bgzpack: 未找到 ${key} 平台的预编译二进制 (${bin})`);
  console.error('随包平台：darwin_amd64 / darwin_arm64 / linux_amd64 / linux_arm64 / windows_amd64 / windows_arm64');
  console.error('若从源码构建，请先运行 npm run build:cli && npm run copy:cli');
  process.exit(1);
}

const r = spawnSync(bin, process.argv.slice(2), { stdio: 'inherit' });
if (r.error) {
  console.error(`bgzpack: 启动失败: ${r.error.message}`);
  process.exit(1);
}
process.exit(r.status ?? 1);
