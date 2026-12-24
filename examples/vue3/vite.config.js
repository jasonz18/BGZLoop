import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { isBgLoopTag } from 'bgzloop';

export default defineConfig({
  plugins: [
    vue({
      template: {
        // 让 Vue 模板编译器把 <bg-loop> 当作原生自定义元素，而不是尝试解析为 Vue 组件
        compilerOptions: { isCustomElement: isBgLoopTag },
      },
    }),
  ],
  server: { host: '127.0.0.1', port: 5173 },
  preview: { host: '127.0.0.1', port: 4173 },
});
