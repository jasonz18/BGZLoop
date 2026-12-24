import { createRoot } from 'react-dom/client';
import { defineBgLoopTag } from 'bgzloop';
import App from './App.jsx';
import './style.css';

// 注册 <bg-loop> 自定义元素，供原生标签用法使用
defineBgLoopTag();

createRoot(document.getElementById('root')).render(<App />);
