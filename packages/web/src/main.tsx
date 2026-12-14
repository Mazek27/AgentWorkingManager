import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { installChunkReload } from '@/lib/browser/chunkReload';
import { registerServiceWorker } from '@/lib/browser/serviceWorker';
import App from './App';
// Bundled fonts (no network dependency); the CSS stack in index.css falls back to system-ui / ui-monospace.
import '@fontsource-variable/hanken-grotesk';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import '@fontsource/jetbrains-mono/600.css';
import '@fontsource/jetbrains-mono/700.css';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

installChunkReload();
registerServiceWorker();
