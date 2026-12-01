import './pdf/setupWorker';
import './theme/global.css';
import './theme/app.css';
import './theme/agent.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { EvidenceView } from './review/EvidenceView';

createRoot(document.getElementById('root')!).render(new URLSearchParams(location.search).has('evidence')
  ? <EvidenceView /> : <StrictMode><App /></StrictMode>);
