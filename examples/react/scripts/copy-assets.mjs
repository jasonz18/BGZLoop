import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const exampleRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoAssets = path.resolve(exampleRoot, '../../assets');
const outDir = path.join(exampleRoot, 'public/bgz');

const files = [
  ['webp/bg.bgz', 'bg.bgz'],
  ['webp/bg.poster.webp', 'bg.poster.webp'],
  ['webp/demo2.bgz', 'demo2.bgz'],
  ['webp/demo2.poster.webp', 'demo2.poster.webp'],
];

await mkdir(outDir, { recursive: true });
for (const [from, to] of files) {
  await copyFile(path.join(repoAssets, from), path.join(outDir, to));
}
console.log(`已复制 ${files.length} 个 .bgz / poster 资源到 examples/react/public/bgz/`);
