import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app.tsx';
import { PortalProvider } from './hooks.tsx';
import { openPortal } from './lib/state.ts';
import './styles.css';

// The portal instance is created once; every page reads the same state and calls the same methods.
const container = document.getElementById('root');
if (!container) throw new Error('missing #root');

openPortal()
  .then((portal) => {
    createRoot(container).render(
      <StrictMode>
        <PortalProvider portal={portal}>
          <App />
        </PortalProvider>
      </StrictMode>,
    );
    // Health is cheap and unauthenticated: it tells the operator at once whether the relay is reachable.
    void portal.checkRelay().catch(() => undefined);
  })
  .catch((error: unknown) => {
    container.textContent = `LifeMesh 门户无法初始化：${error instanceof Error ? error.message : String(error)}`;
  });
