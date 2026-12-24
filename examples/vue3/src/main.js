import { createApp } from 'vue';
import { BgzLoop } from 'bgzloop';
import App from './App.vue';
import './style.css';

// 注册 <bg-loop> 自定义元素并配置 Vue 模板编译器
createApp(App).use(BgzLoop).mount('#app');
