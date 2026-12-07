import { createApp } from 'vue';
import App from '@/app/App.vue';
import { router } from '@/app/router';
import { loadRuntimeConfig } from '@/shared/config/app-config';
import '@/shared/assets/fonts/roboto.css';
import '@/shared/assets/fonts/material-symbols.css';
import '@/app/styles/main.css';

const app = createApp(App);
void loadRuntimeConfig();
app.use(router);
app.mount('#app');
