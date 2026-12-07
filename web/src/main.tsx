/**
 * Entry point: renders the app, starts the offline queue and update checks, registers the service worker.
 *
 * The service worker (web/public/sw.js) is registered in production builds only.
 */
import { render } from 'preact';
import { App } from './app';
import { startQueue } from './queue';
import { startUpdates } from './update';
import './styles.css';

render(<App />, document.getElementById('app')!);
startQueue();
startUpdates();

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register('/sw.js').catch((e) => console.warn('service worker registration failed', e));
}
