import { createApp } from 'vue';
import ElementPlus from 'element-plus';
import { elementLocale } from './locale';
import 'element-plus/dist/index.css';
import './style.css';
import App from './App.vue';
createApp(App).use(ElementPlus, { locale: elementLocale.value }).mount('#app');
