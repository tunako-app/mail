import '@tunako/ui/styles.css';
import '@tunako/react/styles.css';
import { TunakoApp } from '@tunako/react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app';
import { PublicApp } from './pages/public';
import './mail.css';

const root = document.getElementById('root');
if (!root) throw new Error('#root is missing');
// The public booking pages (`/rdv/...`) have no sign-in: they do not go through TunakoApp.
const isPublic = window.location.pathname.startsWith('/rdv/');
createRoot(root).render(
  <StrictMode>
    {isPublic ? (
      <PublicApp />
    ) : (
      <TunakoApp>
        <App />
      </TunakoApp>
    )}
  </StrictMode>,
);
