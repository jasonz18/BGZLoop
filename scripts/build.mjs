import { build } from 'esbuild';
import { copyFile, mkdir, readdir, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');

/** 让 Vue 入口复用已构建的核心包，避免两份 BgLoop 运行时 */
function coreExternal(target) {
  return {
    name: 'core-external',
    setup(b) {
      b.onResolve({ filter: /bgpack\/bg-loop\.js$/ }, () => ({ path: target, external: true }));
    },
  };
}

const common = {
  absWorkingDir: root,
  bundle: true,
  minify: false,          // 保留 Worker toString 注入机制的稳定性与可读性
  sourcemap: false,
  target: ['es2020'],
  platform: 'browser',
  logLevel: 'warning',
};

await mkdir(dist, { recursive: true });

const jobs = [
  { ...common, entryPoints: ['src/index.js'], format: 'esm', outfile: 'dist/bgzloop.js' },
  { ...common, entryPoints: ['src/index.js'], format: 'cjs', outfile: 'dist/bgzloop.cjs' },
  {
    ...common, entryPoints: ['src/vue.js'], format: 'esm', outfile: 'dist/vue.mjs',
    external: ['vue'], plugins: [coreExternal('./bgzloop.js')],
  },
  {
    ...common, entryPoints: ['src/vue.js'], format: 'cjs', outfile: 'dist/vue.cjs',
    external: ['vue'], plugins: [coreExternal('./bgzloop.cjs')],
  },
  {
    ...common, entryPoints: ['src/react.js'], format: 'esm', outfile: 'dist/react.mjs',
    external: ['react'], plugins: [coreExternal('./bgzloop.js')],
  },
  {
    ...common, entryPoints: ['src/react.js'], format: 'cjs', outfile: 'dist/react.cjs',
    external: ['react'], plugins: [coreExternal('./bgzloop.cjs')],
  },
];

for (const job of jobs) await build(job);
await copyFile(path.join(root, 'types/index.d.ts'), path.join(dist, 'index.d.ts'));
await copyFile(path.join(root, 'types/vue.d.ts'), path.join(dist, 'vue.d.ts'));
await copyFile(path.join(root, 'types/react.d.ts'), path.join(dist, 'react.d.ts'));

const files = (await readdir(dist)).sort();
console.log('dist/ 构建完成：');
for (const f of files) {
  const { size } = await stat(path.join(dist, f));
  console.log(`  ${f.padEnd(16)} ${(size / 1024).toFixed(1)} KB`);
}
