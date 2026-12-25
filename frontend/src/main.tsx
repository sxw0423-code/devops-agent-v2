import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from '@/App';
import { applyTheme, type ThemeMode } from '@/lib/utils';
import '@/index.css';

const savedTheme = (localStorage.getItem('devops_v2_theme') as ThemeMode | null) || 'light';
applyTheme(savedTheme);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
