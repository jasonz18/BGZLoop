import { cp, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// 把 tools/bgzpack/dist/<os>_<arch>/bgzpack[.exe] 复制到 bin/<os>_<arch>/，
// 随 npm 包分发，使消费者无需 Python / Go 环境即可使用 Go 版转换器。
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const targets = [
  'darwin_amd64', 'darwin_arm64',
  'linux_amd64', 'linux_arm64',
  'windows_amd64', 'windows_arm64',
];

let count = 0;
const missing = [];
for (const key of targets) {
  const exe = key.startsWith('windows_') ? 'bgzpack.exe' : 'bgzpack';
  const src = path.join(root, 'tools', 'bgzpack', 'dist', key, exe);
  if (!existsSync(src)) {
    missing.push(`${key}/${exe}`);
    continue;
  }
  const dstDir = path.join(root, 'bin', key);
  await mkdir(dstDir, { recursive: true });
  await cp(src, path.join(dstDir, exe));
  count++;
}

if (count === 0) {
  console.error('copy-cli: 未找到任何 bgzpack 二进制，请先运行 npm run build:cli');
  process.exit(1);
}
console.log(`bin/ 已同步 ${count} 个平台二进制${missing.length ? `（缺失 ${missing.join(', ')}）` : ''}`);
